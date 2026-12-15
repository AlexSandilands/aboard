import { join } from "node:path";
import type { ServicePart, ServiceSwitches } from "@repo/contracts";
import type { Config } from "../config.ts";
import { unknownMigrations } from "../db/database.ts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { serverDatabaseIsNewer } from "../db/serverDatabase.ts";
import { messageOf } from "../integrations/util.ts";
import { withLogPrefix } from "../logging.ts";
import type { RunningServer, ServiceParts } from "../server.ts";
import { runningServer } from "../serverFile.ts";
import { readSwitches } from "./switches.ts";

// The machine's background service (docs/features/fleet.md#the-service, ADR 0027): one process holding the runner and
// the local server, which are two servers with a data dir each. It starts and stops them to match the switches, and one
// that can't start leaves the other alone.

const CHECK_MS = 2_000;
/** How long a server that couldn't start waits for another try: its port may be the desktop app's for now. */
const RETRY_MS = 15_000;

export interface SupervisorDeps {
  runner: Config;
  /** Read when it is first switched on, as that makes its data dir. */
  server: () => Config;
  start(config: Config, parts: ServiceParts): Promise<RunningServer>;
  /** The runner has put a new release in place: the process has to start again. */
  onRestart: () => void;
  checkMs?: number;
  retryMs?: number;
  log?: Pick<Console, "info" | "warn">;
}

export interface Supervisor extends ServiceParts {
  /** Starts what is switched on, and follows the switches until `close`. */
  start(): Promise<void>;
  close(): Promise<void>;
}

const NAMES: Record<ServicePart, string> = { runner: "runner", server: "local server" };
// The runner first: the local server asks which runner it runs beside as it starts.
const PARTS: readonly ServicePart[] = ["runner", "server"];

/** The runs stopping it would cut short: a board's own, and those of a runner it hosts. */
const runsOf = ({ ctx, contexts, hostedRunner }: RunningServer): number =>
  ctx.config.role === "runner"
    ? ctx.integrations.runnerHost.machineWorkInFlight()
    : contexts().reduce((sum, board) => sum + board.integrations.asLocalBoard().workInFlight(), 0) +
      (hostedRunner?.own().runs ?? 0);

/** Whether a newer version used the data in `homeDir` last. A board other than the first says so at its own address. */
const dataIsNewer = ({ dbPath, homeDir }: Pick<Config, "dbPath" | "homeDir">): boolean =>
  unknownMigrations(dbPath).length > 0 || serverDatabaseIsNewer(join(homeDir, SERVER_DB_FILE));

export function createSupervisor(deps: SupervisorDeps): Supervisor {
  const log = deps.log ?? console;
  const running: Record<ServicePart, RunningServer | null> = { runner: null, server: null };
  const retryAt: Record<ServicePart, number> = { runner: 0, server: 0 };
  /** The last thing said of each, so a wait or a failure that goes on is said once. */
  const said: Record<ServicePart, string | null> = { runner: null, server: null };
  let switches: ServiceSwitches | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  // One check at a time: starting or stopping a server takes longer than the interval.
  let queue: Promise<void> = Promise.resolve();

  const parts: ServiceParts = {
    runner: () => running.runner,
    server: () => running.server,
    runnerOn: () => {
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
      return switches ?? { runner: true, server: false, now: [] };
    }
  }

  const hostedRuns = () => running.server?.hostedRunner?.own().runs ?? 0;

  /**
   * Makes way for the service's runner: the local server may be hosting one of its own, from while this one was off, and
   * a machine has one. False while that one still has runs going.
   */
  async function hostedRunnerGone(): Promise<boolean> {
    const hosted = running.server?.hostedRunner;
    if (!hosted?.own().running) return true;
    if (hostedRuns() > 0) {
      say("runner", "the runner starts when the runs of the one the local server hosts have ended");
      return false;
    }
    await hosted.start();
    return true;
  }

  async function startPart(part: ServicePart): Promise<void> {
    if (Date.now() < retryAt[part]) return;
    if (part === "runner" && !(await hostedRunnerGone())) return;
    try {
      const config = part === "runner" ? deps.runner : deps.server();
      // Two servers on one database would fight. The desktop app may be running its own here: this one takes over when
      // it ends.
      const other = await runningServer(config.homeDir);
      if (other) throw new Error(`another one is running on its data dir, at ${other.url}`);
      // The app updates by itself and this service by its runner, so the app may have left the data at a newer version.
      if (part === "server" && dataIsNewer(config)) {
        throw new Error(
          "its data was last used by a newer version, which this one could damage. Update the service: run the " +
            "install command again",
        );
      }
      const started = await withLogPrefix(`[${part}]`, () => deps.start(config, parts));
      running[part] = started;
      said[part] = null;
      if (part === "runner") started.onRestart(deps.onRestart);
      log.info(`[service] the ${NAMES[part]} is listening on ${started.url}  (data: ${config.homeDir})`);
    } catch (error) {
      retryAt[part] = Date.now() + (deps.retryMs ?? RETRY_MS);
      say(part, `the ${NAMES[part]} can't start yet: ${messageOf(error)}`);
    }
  }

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
    const runnerNow = () => [running.runner, switches?.runner, said.runner];
    const before = runnerNow();
    const was = switches;
    switches = readFile();
    for (const part of PARTS) {
      if (closed) return;
      if (switches[part] && !running[part]) await startPart(part);
      else if (!switches[part] && running[part]) await stopPart(part, switches.now.includes(part));
      // Switched off before it could start: the next time starts at once.
      if (!switches[part]) retryAt[part] = 0;
      if (was?.[part] && !switches[part] && !running[part]) said[part] = null;
    }
    // The local server shows the runner beside it, and hosts one of its own only while that is switched off. One with runs
    // still going is left to finish them.
    const finishing = switches.runner && hostedRuns() > 0;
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
