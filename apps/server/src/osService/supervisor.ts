import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SERVER_MOVED_FILE,
  standaloneRunner,
  type ServiceMovedNotice,
  type ServicePart,
  type ServiceSwitches,
} from "@repo/contracts";
import { listeningOn, type Config } from "../config.ts";
import { unknownMigrations } from "../db/database.ts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import type { BoardSummary } from "../boards/types.ts";
import { serverDatabaseIsNewer } from "../db/serverDatabase.ts";
import { messageOf } from "../integrations/util.ts";
import { withLogPrefix } from "../logging.ts";
import type { RunningServer, ServiceParts } from "../server.ts";
import { runningServer } from "../serverFile.ts";
import type { ServiceUpdate } from "../updates/service.ts";
import { readSwitches, writeSwitches } from "./switches.ts";

// The machine's background service (docs/features/fleet.md#the-service, ADR 0027): one process holding the runner and
// this computer's Cortex, which are servers with a data dir each. It starts and stops them to match the switches, and one
// that can't start leaves the other alone. Cortex has this computer's runner inside it (ADR 0041), so while Cortex is
// switched on the service runs no runner of its own.

const CHECK_MS = 2_000;
/** How long a server that couldn't start waits for another try: its port may be the desktop app's for now. */
const RETRY_MS = 15_000;
/** A new version on trial goes back after this many failed starts of Cortex: one may only have met a busy port. */
const TRIAL_TRIES = 3;
const TRIAL_RETRY_MS = 5_000;

/** Another server is on the data dir, the desktop app's say: nobody's fault, and waited for. */
class DataInUseError extends Error {}

export interface SupervisorDeps {
  runner: Config;
  /** This computer's Cortex. Read when it is first switched on, as that makes its data dir. */
  cortex: () => Config;
  start(config: Config, parts: ServiceParts): Promise<RunningServer>;
  /** `current` points at another release (the runner's update, or Cortex's): the process has to start again. */
  onRestart: () => void;
  /** How Cortex updates itself (ADR 0057); null where the service can't put a release in place. */
  update?: ServiceUpdate | null;
  /** How long a new version on trial waits between its tries. */
  trialRetryMs?: number;
  checkMs?: number;
  retryMs?: number;
  log?: Pick<Console, "info" | "warn">;
}

export interface Supervisor extends ServiceParts {
  /** This computer's Cortex, null while it doesn't run. */
  cortex: () => RunningServer | null;
  /** Starts what is switched on, and follows the switches until `close`. */
  start(): Promise<void>;
  close(): Promise<void>;
}

const NAMES: Record<ServicePart, string> = { runner: "runner", cortex: "local Cortex" };
// The runner first, Cortex last: it starts this computer's runner itself, once the service's has stopped.
const PARTS: readonly ServicePart[] = ["runner", "cortex"];

/** The runs stopping it would cut short: a runner's, or those of the runner a Cortex runs inside it. */
const runsOf = ({ ctx, localRunner }: RunningServer): number =>
  // Cortex runs nothing itself: what it starts runs on a runner.
  (ctx.config.role === "runner" ? ctx : localRunner?.server()?.ctx)?.integrations.runnerHost.machineWorkInFlight() ?? 0;

/** Whether the service wants `part` running: the runner only while Cortex, which has one inside, is off. */
const wanted = (switches: ServiceSwitches, part: ServicePart): boolean =>
  part === "runner" ? standaloneRunner(switches) : switches[part];

/** Whether a newer version used the data in `homeDir` last. A board other than the first says so at its own address. */
export const dataIsNewer = ({ dbPath, homeDir }: Pick<Config, "dbPath" | "homeDir">): boolean =>
  unknownMigrations(dbPath).length > 0 || serverDatabaseIsNewer(join(homeDir, SERVER_DB_FILE));

export function createSupervisor(deps: SupervisorDeps): Supervisor {
  const log = deps.log ?? console;
  const running: Record<ServicePart, RunningServer | null> = { runner: null, cortex: null };
  const retryAt: Record<ServicePart, number> = { runner: 0, cortex: 0 };
  /** The last thing said of each, so a wait or a failure that goes on is said once. */
  const said: Record<ServicePart, string | null> = { runner: null, cortex: null };
  let switches: ServiceSwitches | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  // One check at a time: starting or stopping a server takes longer than the interval.
  let queue: Promise<void> = Promise.resolve();
  const update = deps.update ?? null;
  /**
   * What this start still has to do about an update: `settling` until it was asked, `trying` while this new version has yet
   * to show that it works, `leaving` while the process ends for another release.
   */
  let updating: "settling" | "trying" | "leaving" | "no" = update ? "settling" : "no";
  let failedTries = 0;

  const parts: ServiceParts = {
    update: update && {
      install: update.install,
      shortOfRoom: update.shortOfRoom,
      outcome: update.outcome,
      told: update.told,
      apply: (version) => enqueueUpdate(update, version),
    },
    opened: (boards) => {
      if (updating === "trying") update!.checkBoards(boards.all());
    },
    started: () => {
      if (updating === "trying") update!.succeeded();
    },
    runner: () => running.runner,
    cortexConfig: () => deps.cortex(),
    switchToCortex: () => {
      writeSwitches(deps.runner.homeDir, { ...readFile(), cortex: true });
      void enqueue(check);
    },
  };

  const say = (part: ServicePart, message: string) => {
    if (said[part] === message) return;
    said[part] = message;
    log.warn(`[service] ${message}`);
  };

  function readFile(): ServiceSwitches {
    try {
      return readSwitches(deps.runner.homeDir);
    } catch (error) {
      say("runner", `the switches can't be read, so nothing changes: ${messageOf(error)}`);
      return switches ?? { runner: true, cortex: false, now: [] };
    }
  }

  async function startPart(part: ServicePart): Promise<void> {
    if (Date.now() < retryAt[part]) return;
    // Its runner takes the service's place on the runner's data dir, which the service's leaves once its runs have ended.
    if (part === "cortex" && running.runner) {
      say("cortex", "the local Cortex starts when the runs of the service's runner have ended");
      return;
    }
    try {
      await openPart(part);
    } catch (error) {
      retryAt[part] = Date.now() + (deps.retryMs ?? RETRY_MS);
      say(part, `the ${NAMES[part]} can't start yet: ${messageOf(error)}`);
    }
  }

  async function openPart(part: ServicePart): Promise<void> {
    const config = part === "runner" ? deps.runner : deps.cortex();
    // Two servers on one database would fight. The desktop app may be running its own here: this one takes over when
    // it ends.
    const other = await runningServer(config.homeDir);
    if (other) throw new DataInUseError(`another one is running on its data dir, at ${other.url}`);
    // The app updates by itself and this service by its runner, so the app may have left the data at a newer version.
    if (part !== "runner" && dataIsNewer(config)) {
      throw new Error(
        "its data was last used by a newer version, which this one could damage. Update the service: run the " +
          "install command again",
      );
    }
    const started = await withLogPrefix(`[${part}]`, () => deps.start(config, parts));
    running[part] = started;
    said[part] = null;
    if (part === "runner") started.onRestart(deps.onRestart);
    if (part === "cortex") started.onServerMove(serverMoveHooks());
    log.info(
      `[service] the ${NAMES[part]} is listening on ${listeningOn(config, started.port)}  (data: ${config.homeDir})`,
    );
  }

  /**
   * An update that is under way as this process starts (ADR 0057), before anything opens the data: the way back, or this new
   * version's trial, whether Cortex is switched on or not. True once the service can go on as ever. Never throws.
   */
  async function settleUpdate(): Promise<boolean> {
    if (!update || updating === "no") return true;
    if (updating === "leaving" || Date.now() < retryAt.cortex) return false;
    try {
      const under = updating === "settling" ? update.underWay() : null;
      // Whatever the copy would replace, or the trial would run on, is another server's now.
      if (under && (await runningServer(under.cortex))) update.leaveToOther();
      // Its runner's folder is no reason to stay on a version that doesn't work, so that is waited for.
      else if (under?.putsBack) await requireNoRunner(under.runner);
      if (updating === "settling") {
        const next = update.atStart();
        if (next === "leave") return leave();
        updating = next === "try" ? "trying" : "no";
        if (updating === "no") return true;
        log.info("[service] trying the new version");
      }
    } catch (error) {
      // Cortex isn't started on data that may be half put back.
      retryAt.cortex = Date.now() + (deps.retryMs ?? RETRY_MS);
      say("cortex", `the local Cortex can't start until its update is undone: ${messageOf(error)}`);
      return false;
    }
    try {
      await openPart("cortex");
    } catch (error) {
      if (error instanceof DataInUseError) {
        update.leaveToOther();
        updating = "no";
        return true;
      }
      failedTries += 1;
      retryAt.cortex = Date.now() + (deps.trialRetryMs ?? TRIAL_RETRY_MS);
      say("cortex", `the new version of the local Cortex didn't start: ${messageOf(error)}`);
      if (failedTries < TRIAL_TRIES) {
        try {
          update.didntStart(messageOf(error));
        } catch (cause) {
          log.warn(`[service] couldn't write down why the new version didn't start: ${messageOf(cause)}`);
        }
        return false;
      }
      try {
        update.goBack(messageOf(error));
      } catch (cause) {
        say("cortex", `the local Cortex can't go back to the version before: ${messageOf(cause)}`);
        return false;
      }
      return leave();
    }
    updating = "no";
    return true;
  }

  /** Throws, naming it, when a runner runs on this computer's runner folder that isn't in `cortex`. */
  const requireNoRunner = async (home: string, cortex: RunningServer | null = null): Promise<void> => {
    const other = await runningServer(home);
    if (!other || other.url === cortex?.localRunner?.server()?.url) return;
    throw new Error(
      `another runner runs at ${other.url} on this computer's runner folder (${home}), whose data an update copies ` +
        "and may have to put back. Stop that one first",
    );
  };

  const leave = (): false => {
    updating = "leaving";
    deps.onRestart();
    return false;
  };

  /** Runs once no check does. Cortex has asked for it, and it stops first, so nothing it writes is missing from the copy. */
  const enqueueUpdate = (here: ServiceUpdate, version: string): Promise<void> => {
    // Settled as it begins: Cortex, which asked, is gone by the time it ends.
    let begun!: () => void;
    let refused!: (error: unknown) => void;
    const asked = new Promise<void>((resolve, reject) => {
      begun = resolve;
      refused = reject;
    });
    const work = enqueue(async () => {
      const cortex = running.cortex;
      let boards: BoardSummary[];
      try {
        if (closed || updating !== "no" || !cortex?.boards) throw new Error("the service is stopping or starting");
        await requireNoRunner(deps.runner.homeDir, cortex);
        boards = cortex.boards.all();
        here.begin(version, boards);
      } catch (error) {
        refused(error);
        return;
      }
      begun();
      updating = "leaving";
      try {
        await stopPart("cortex", true);
        await requireNoRunner(deps.runner.homeDir);
        await here.copyAndSwitch(boards);
        deps.onRestart();
      } catch (error) {
        // Nothing has changed: this version goes on, and says at its start why it is still the one.
        // Should that fail too, the next check goes by what was written down, as a start of the service does.
        updating = "settling";
        here.abandon(messageOf(error));
        updating = "no";
        retryAt.cortex = 0;
        await startPart("cortex");
      }
    });
    work.catch((error: unknown) => log.warn(`[service] the update couldn't be undone yet: ${messageOf(error)}`));
    return asked;
  };

  /**
   * A server move of the local Cortex (ADR 0043): it starts again to switch to the copy, and once the server moved away
   * it is switched off for the runner to run alone, now connected to the new address.
   */
  const serverMoveHooks = () => ({
    stopsAfterMove: true,
    relaunch: () =>
      void enqueue(async () => {
        if (running.cortex) await stopPart("cortex", true);
        retryAt.cortex = 0;
        await startPart("cortex");
      }),
    stopHere: (url: string) => {
      // For the desktop app, which this process can't tell: it shows the server at its new address.
      const notice: ServiceMovedNotice = { url, at: new Date().toISOString() };
      writeFileSync(join(deps.runner.homeDir, SERVER_MOVED_FILE), `${JSON.stringify(notice)}\n`);
      writeSwitches(deps.runner.homeDir, { ...readFile(), cortex: false, runner: true, now: ["cortex"] });
      void enqueue(check);
    },
  });

  async function stopPart(part: ServicePart, now: boolean): Promise<void> {
    const server = running[part]!;
    const runs = runsOf(server);
    if (runs > 0 && !now) {
      say(part, `the ${NAMES[part]} is switched off, and stops when its runs have ended`);
      return;
    }
    running[part] = null;
    said[part] = null;
    await server.close();
    log.info(`[service] the ${NAMES[part]} is switched off`);
  }

  async function check(): Promise<void> {
    if (closed || !(await settleUpdate())) return;
    const was = switches;
    switches = readFile();
    for (const part of PARTS) {
      if (closed) return;
      const on = wanted(switches, part);
      if (on && !running[part]) await startPart(part);
      else if (!on && running[part]) await stopPart(part, switches.now.includes(part));
      // Switched off before it could start: the next time starts at once.
      if (!on) retryAt[part] = 0;
      if (was && wanted(was, part) && !on && !running[part]) said[part] = null;
    }
  }

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    queue = queue.then(work, work);
    return queue;
  };

  return {
    ...parts,
    cortex: () => running.cortex,
    async start() {
      await enqueue(check);
      if (closed) return;
      // What keeps the process alive while both are switched off.
      timer = setInterval(() => {
        enqueue(check).catch((error: unknown) => log.warn(`[service] ${messageOf(error)}`));
      }, deps.checkMs ?? CHECK_MS);
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await enqueue(async () => {
        for (const part of [...PARTS].reverse()) {
          const server = running[part];
          running[part] = null;
          await server?.close();
        }
      });
    },
  };
}
