import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SERVER_MOVED_FILE,
  standaloneRunner,
  type ServiceMovedNotice,
  type ServicePart,
  type ServiceSwitches,
} from "@repo/contracts";
import type { Config } from "../config.ts";
import { unknownMigrations } from "../db/database.ts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { serverDatabaseIsNewer } from "../db/serverDatabase.ts";
import { messageOf } from "../integrations/util.ts";
import { withLogPrefix } from "../logging.ts";
import type { RunningServer, ServiceParts } from "../server.ts";
import { runningServer } from "../serverFile.ts";
import { readSwitches, writeSwitches } from "./switches.ts";

// The machine's background service (docs/features/fleet.md#the-service, ADR 0027): one process holding the runner, the
// local server and this computer's Cortex, which are servers with a data dir each. It starts and stops them to match the
// switches, and one that can't start leaves the others alone. Cortex has this computer's runner inside it (ADR 0041), so
// while Cortex is switched on the service runs no runner of its own.

const CHECK_MS = 2_000;
/** How long a server that couldn't start waits for another try: its port may be the desktop app's for now. */
const RETRY_MS = 15_000;

export interface SupervisorDeps {
  runner: Config;
  /** Read when it is first switched on, as that makes its data dir. */
  server: () => Config;
  /** The same for this computer's Cortex. */
  cortex: () => Config;
  start(config: Config, parts: ServiceParts): Promise<RunningServer>;
  /** The runner has put a new release in place: the process has to start again. */
  onRestart: () => void;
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

const NAMES: Record<ServicePart, string> = { runner: "runner", server: "local server", cortex: "local Cortex" };
// The runner first: the local server asks which runner it runs beside as it starts. Cortex last: it starts this
// computer's runner itself, once the service's has stopped.
const PARTS: readonly ServicePart[] = ["runner", "server", "cortex"];

/** The runs stopping it would cut short: a board's own, and those of a runner it hosts or runs inside it. */
const runsOf = ({ ctx, contexts, hostedRunner, localRunner }: RunningServer): number => {
  if (ctx.config.role === "runner") return ctx.integrations.runnerHost.machineWorkInFlight();
  const inside = localRunner?.server()?.ctx.integrations.runnerHost.machineWorkInFlight() ?? 0;
  // Cortex runs nothing itself: what it starts runs on a runner.
  if (ctx.config.role === "cortex") return inside;
  return (
    contexts().reduce((sum, board) => sum + board.integrations.asLocalBoard().workInFlight(), 0) +
    (hostedRunner?.own().runs ?? 0)
  );
};

/** Whether the service wants `part` running: the runner only while Cortex, which has one inside, is off. */
const wanted = (switches: ServiceSwitches, part: ServicePart): boolean =>
  part === "runner" ? standaloneRunner(switches) : switches[part];

/** Whether a newer version used the data in `homeDir` last. A board other than the first says so at its own address. */
const dataIsNewer = ({ dbPath, homeDir }: Pick<Config, "dbPath" | "homeDir">): boolean =>
  unknownMigrations(dbPath).length > 0 || serverDatabaseIsNewer(join(homeDir, SERVER_DB_FILE));

export function createSupervisor(deps: SupervisorDeps): Supervisor {
  const log = deps.log ?? console;
  const running: Record<ServicePart, RunningServer | null> = { runner: null, server: null, cortex: null };
  const retryAt: Record<ServicePart, number> = { runner: 0, server: 0, cortex: 0 };
  /** The last thing said of each, so a wait or a failure that goes on is said once. */
  const said: Record<ServicePart, string | null> = { runner: null, server: null, cortex: null };
  let switches: ServiceSwitches | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  // One check at a time: starting or stopping a server takes longer than the interval.
  let queue: Promise<void> = Promise.resolve();

  const parts: ServiceParts = {
    runner: () => running.runner,
    server: () => running.server,
    cortexConfig: () => deps.cortex(),
    switchToCortex: () => {
      writeSwitches(deps.runner.homeDir, { ...readFile(), cortex: true, server: false });
      void enqueue(check);
    },
    runnerOn: () => {
      // A runner inside Cortex holds the runner's port and data dir as the service's would: the local server hosts none.
      if (switches?.cortex) return { problem: null };
      if (!switches?.runner) return null;
      const problem = running.runner ? null : said.runner;
      return { problem: problem && problem[0]!.toUpperCase() + problem.slice(1) };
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
      return switches ?? { runner: true, server: false, cortex: false, now: [] };
    }
  }

  const hostedRuns = () => running.server?.hostedRunner?.own().runs ?? 0;

  /**
   * Makes way for the service's runner: the local server may be hosting one of its own, from while this one was off, and
   * a machine has one. False while that one still has runs going.
   */
  async function hostedRunnerGone(part: "runner" | "cortex"): Promise<boolean> {
    const hosted = running.server?.hostedRunner;
    if (!hosted?.own().running) return true;
    if (hostedRuns() > 0) {
      say(part, `the ${NAMES[part]} starts when the runs of the runner the local server hosts have ended`);
      return false;
    }
    await hosted.start();
    return true;
  }

  async function startPart(part: ServicePart): Promise<void> {
    if (Date.now() < retryAt[part]) return;
    if (part !== "server" && !(await hostedRunnerGone(part))) return;
    // Its runner takes the service's place on the runner's data dir, which the service's leaves once its runs have ended.
    if (part === "cortex" && running.runner) {
      say("cortex", "the local Cortex starts when the runs of the service's runner have ended");
      return;
    }
    try {
      const config = part === "runner" ? deps.runner : part === "server" ? deps.server() : deps.cortex();
      // Two servers on one database would fight. The desktop app may be running its own here: this one takes over when
      // it ends.
      const other = await runningServer(config.homeDir);
      if (other) throw new Error(`another one is running on its data dir, at ${other.url}`);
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
      log.info(`[service] the ${NAMES[part]} is listening on ${started.url}  (data: ${config.homeDir})`);
    } catch (error) {
      retryAt[part] = Date.now() + (deps.retryMs ?? RETRY_MS);
      say(part, `the ${NAMES[part]} can't start yet: ${messageOf(error)}`);
    }
  }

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
    if (closed) return;
    const runnerNow = () => [running.runner, switches?.runner, switches?.cortex, said.runner];
    const before = runnerNow();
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
    // The local server shows the runner beside it, and hosts one of its own only while that is switched off. One with runs
    // still going is left to finish them.
    const finishing = (standaloneRunner(switches) || switches.cortex) && hostedRuns() > 0;
    if (!finishing && runnerNow().some((value, i) => value !== before[i])) {
      await running.server?.hostedRunner?.start();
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
        // The local server first: it reads the runner beside it as it stops.
        for (const part of [...PARTS].reverse()) {
          const server = running[part];
          running[part] = null;
          await server?.close();
        }
      });
    },
  };
}
