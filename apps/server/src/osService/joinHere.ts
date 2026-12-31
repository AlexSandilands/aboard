import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  BRAND,
  CONNECTION_PATH,
  DEFAULT_CORTEX_PORT,
  JOIN_HERE_COMMAND,
  JOIN_ONLY_EXIT_CODE,
  JOIN_ONLY_FLAG,
  JOIN_PORT_FLAG,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  compareReleaseVersions,
  standaloneRunner,
} from "@repo/contracts";
import { connectCommand, credentialWorks, defaultDeps as connectDeps, runConnectCommand } from "../cli/connect.ts";
import { runnerRefusal } from "../boards/legacyFolder.ts";
import { serviceConfigs } from "../config.ts";
import { createConnectionFile, type StoredConnection } from "../fleet/runner/connectionFile.ts";
import { JoinError, findBoard } from "../fleet/runner/join.ts";
import { FleetClientError, boardAddress } from "../fleet/shared/addresses.ts";
import { messageOf } from "../integrations/util.ts";
import { runningServer } from "../serverFile.ts";
import {
  cantInstall,
  defaultDeps as serviceDeps,
  runServiceCommand,
  runnerIsServices,
  servicePath,
  servicePid,
  serviceRunning,
  stopCommand,
  type ServiceDeps,
} from "./cli.ts";
import { ofInstalledService } from "./installedService.ts";
import { ownCortex } from "./setup.ts";
import { dataIsNewer } from "../dataFolder.ts";

// `<id>-server join-here`: what `install-runner.sh --join` leaves to the release it has just downloaded
// (docs/features/fleet.md#one-line-that-installs-and-joins). The line is pasted on a computer in any state, so `--check`
// says first whether it may join, changing nothing; joining then installs only what is missing, and uses the code last.
// A runner that runs is never started again over runs that are going on.

const USAGE = `Usage: ${SERVER_LAUNCHER_NAME} ${JOIN_HERE_COMMAND} --check <url> | [${JOIN_ONLY_FLAG}] [${JOIN_PORT_FLAG} <n>] <url> <code>`;

/** How often, and how far apart, the runner's process is looked at for runs: it starts short commands of its own too. */
const IDLE_LOOKS = 6;
const IDLE_LOOK_MS = 500;

export interface JoinHereDeps {
  service: ServiceDeps;
  /** The server that answers at an address, asked without the code. Throws when none does. */
  board: (url: string) => Promise<{ instanceId: string }>;
  /** `<id>-server connect …`, on the service's runner. */
  connect: (args: string[]) => Promise<number>;
  /** What this computer's runner connects to, running or not. */
  connection: () => StoredConnection | null;
  /** Whether the board this computer works for still takes its credential; null when it can't say. */
  credentialWorks: (connection: StoredConnection) => Promise<boolean | null>;
  /** The runner that runs here, or null, and whether it connects to a board by itself, as those from before 0.17 don't. */
  runner: () => Promise<{ version: string; connects: boolean } | null>;
  /** Why no runner of this version may open the runner's folder, or null. */
  dataRefusal: () => string | null;
  /** The command that ends the connection. */
  disconnect: string;
  /** This computer has the launcher's command. One with only the desktop app doesn't, and a refused line leaves none. */
  hasCommand: () => boolean;
  cortexPort: number;
}

/** Why this computer can't join, in words for the person who pasted the line. */
class Refusal extends Error {}

/** A runner that runs here and isn't the service's: the desktop app's, or one started by hand. */
const othersRunner = async ({ service }: JoinHereDeps): Promise<string | null> => {
  const url = await service.runnerUrl();
  return url && !(await runnerIsServices(service)) ? url : null;
};

/**
 * Whether nothing runs on the running service, which each run is a child process of. Asked of the OS: its runner is too old
 * to say, or doesn't answer.
 */
async function runsNothing(service: ServiceDeps): Promise<boolean> {
  const pid = servicePid(service);
  if (pid === null) return false;
  if (pid === 0) return true;
  for (let look = 0; look < IDLE_LOOKS; look++) {
    if (look > 0) await service.sleep(IDLE_LOOK_MS);
    const { status } = service.run("pgrep", ["-P", String(pid)]);
    if (status === 1) return true;
    // No pgrep, or it failed: not known to be idle.
    if (status !== 0) return false;
  }
  return false;
}

const IN_THE_APP = "in the desktop app, with Where the server runs… in its tray menu (the menu bar on a Mac)";

/** Whether the server at `url` has the board this computer joined too, whichever of its boards and addresses that is. */
async function hasOurBoard(url: string, connection: StoredConnection, deps: JoinHereDeps): Promise<boolean> {
  const there = await deps.board(`${new URL(url).origin}${new URL(connection.url).pathname}`).catch(() => null);
  return there?.instanceId === connection.board.instanceId;
}

/** The connection this computer has works for the server already: which one, and what else to say about it. */
interface Served {
  served: string;
  more: string;
}

/**
 * What a computer that works for a board already does about the one at `url`. It joins (null) when that is the same
 * board: at another address the board takes it back only once its credential is revoked, as the credential is sent
 * nowhere but where it is saved for (cli/connect.ts). It is `served` when its connection works for that server already,
 * so that it needs a runner at most and no code. Otherwise this throws a Refusal.
 */
async function boundElsewhere(
  url: string,
  instanceId: string,
  connection: StoredConnection,
  deps: JoinHereDeps,
): Promise<Served | null> {
  const { board } = connection;
  const at = `${board.name} at ${connection.url}`;
  if (board.instanceId === instanceId && connection.url === boardAddress(url)) return null;
  const works = (await deps.credentialWorks(connection)) === true;
  if (board.instanceId === instanceId) {
    if (!works) return null;
    return {
      served: `This computer is a machine of this board already: it connects to ${at}.`,
      more:
        " To have it connect to the new address instead, first revoke its credential on the board, in Settings › " +
        "Sign-in & devices, then paste the line again.",
    };
  }
  const sameOrigin = new URL(url).origin === new URL(connection.url).origin;
  if ((works && sameOrigin) || (await hasOurBoard(url, connection, deps))) {
    if (works)
      return { served: `This computer works for every board of that server already: it connects to ${at}.`, more: "" };
    throw new Refusal(
      `This computer is a machine of that server already, through its board ${at}, but can't connect there now. ` +
        `Paste the line from the Add machine window of ${board.name} instead: it then works for every board there.`,
    );
  }
  throw new Refusal(
    `This computer already works for another board, ${at}, and a machine serves one. End that first: remove this ` +
      `machine there, in Settings › Cortex, or ${deps.hasCommand() ? `run ${deps.disconnect}` : `choose again ${IN_THE_APP}`}.`,
  );
}

interface Checked {
  /** The runner here that isn't the service's, which joins as it is. */
  othersRunner: string | null;
  /** Joined already: only its runner is missing. */
  bound: Served | null;
  /** The service has to be installed, or started again, which it never is while something may run on it. */
  install: boolean;
}

/** Throws a Refusal when this computer may not join the board at `url`, or has nothing to do for it. Changes nothing. */
async function check(url: string, deps: JoinHereDeps): Promise<Checked> {
  const { service } = deps;
  if (serviceRunning(service) && !service.exists(servicePath(service))) {
    throw new Refusal(
      `The background service is running here, but its file isn't at ${servicePath(service)}, so which runner it runs ` +
        "can't be told. Paste the line in a shell with the XDG_CONFIG_HOME it was installed with.",
    );
  }
  const connection = deps.connection();
  if (
    service.switches().cortex ||
    (await service.cortexUrl()) ||
    (connection && ownCortex(connection.url, deps.cortexPort))
  ) {
    throw new Refusal(
      `This computer runs its own ${BRAND.name} server, Cortex, and is a machine of that one already. To make it a ` +
        `machine of another, first choose the other ${IN_THE_APP}.` +
        (deps.hasCommand()
          ? ` Without the app: \`${SERVER_LAUNCHER_NAME} service cortex off\`, which keeps its data, then ${deps.disconnect}.`
          : ""),
    );
  }
  const board = await deps.board(url);
  const bound = connection && (await boundElsewhere(url, board.instanceId, connection, deps));
  // A credential that works says nothing of a runner here: the app may be closed, or the service stopped.
  if (bound && (await service.runnerUrl()))
    throw new Refusal(`${bound.served} Its runner is running, so nothing needs doing.${bound.more}`);
  const other = await othersRunner(deps);
  const runner = await deps.runner();
  const tooOld = runner && !runner.connects ? `is on ${runner.version}, too old to join by itself` : null;
  if (other) {
    if (!tooOld) return { othersRunner: other, bound: null, install: false };
    throw new Refusal(
      `The runner that runs here at ${other}, the desktop app's perhaps, ${tooOld}. Update it, then paste the line again.`,
    );
  }
  // One that connects joins as it is, and the board updates it once its runs have ended: starting it again ends them.
  if (runner && !tooOld) return { othersRunner: null, bound, install: false };
  const cant = deps.dataRefusal() ?? cantInstall(service);
  if (cant) throw new Refusal(cant);
  // Also with no runner answering: a busy one may only be slow to.
  if (serviceRunning(service) && !(await runsNothing(service))) {
    throw new Refusal(
      `The runner here ${tooOld ?? "doesn't answer"}, and starting it again now could end what runs on it. Paste the ` +
        `line again when nothing does. To end it now instead, run \`${stopCommand(service)}\` first.`,
    );
  }
  return { othersRunner: null, bound, install: true };
}

/** What becomes of a computer that joined with a runner that isn't the service's. */
function afterOthersRunner(service: ServiceDeps): string {
  if (!serviceRunning(service))
    return "This computer is connected while that runner runs: no background service is installed beside it.";
  return standaloneRunner(service.switches())
    ? "When that runner ends, the background service's takes over."
    : "This computer is connected while that runner runs: the background service's stays switched off.";
}

async function joinHere(url: string, code: string, deps: JoinHereDeps, only: boolean): Promise<number> {
  const { service } = deps;
  const { othersRunner: other, bound, install } = await check(url, deps);
  if (other) {
    service.out(`A runner is running here already at ${other}, the desktop app's perhaps, so that one joins.`);
    service.out(afterOthersRunner(service));
  } else if (only && install) {
    // The service would be installed from a release that is about to be deleted.
    throw new Refusal(
      "The runner that was running here has stopped, so this computer hasn't joined, and the code wasn't used. Paste " +
        "the line again.",
    );
  } else {
    const switches = service.switches();
    if (!standaloneRunner(switches)) service.setSwitches({ ...switches, runner: true });
    if (install && (await runServiceCommand(["install"], service)) !== 0) {
      service.out("The code wasn't used. Once that is put right, paste the line again.");
      return 1;
    }
  }
  if (bound) {
    service.out(`${bound.served} Its runner wasn't running and is now, so the code wasn't needed.${bound.more}`);
    return 0;
  }
  const before = deps.connection()?.token;
  const joined = await deps.connect([url, code]);
  if (joined !== 0 && deps.connection()?.token === before) {
    service.out(
      `This computer hasn't joined.${other ? "" : " Its runner is installed and waits."} Once that is put right, paste ` +
        "the line again, with a new code from the Add machine window if this one was used or has expired.",
    );
  } else if (!other && !install) {
    const runner = await deps.runner();
    if (runner && compareReleaseVersions(runner.version, BRAND.version) < 0) {
      service.out(
        `Its runner is on ${runner.version} and keeps running what it runs. The board updates it to ${BRAND.version} ` +
          "once that has ended.",
      );
    }
  }
  return joined;
}

interface JoinHereArgs {
  url: string;
  /** Null to only check. */
  code: string | null;
  only: boolean;
  port: string | null;
}

/** What the arguments ask for, or null when they aren't in the usage. */
function argsOf(args: string[]): JoinHereArgs | null {
  if (args[0] === "--check")
    return args[1] && args.length === 2 ? { url: args[1], code: null, only: false, port: null } : null;
  const only = args[0] === JOIN_ONLY_FLAG;
  const afterOnly = only ? args.slice(1) : args;
  const port = afterOnly[0] === JOIN_PORT_FLAG ? (afterOnly[1] ?? "") : null;
  const [url, code, ...rest] = port === null ? afterOnly : afterOnly.slice(2);
  if (!url || url.startsWith("-") || !code || rest.length > 0 || (port !== null && !/^\d+$/.test(port))) return null;
  return { url, code, only, port };
}

/** Runs `join-here` and returns the exit code. `given`: what a test has instead of this computer. */
export async function runJoinHereCommand(args: string[], given?: JoinHereDeps): Promise<number> {
  const asked = argsOf(args);
  const deps = given ?? defaultDeps(asked?.port ?? null);
  if (!asked) {
    deps.service.out(USAGE);
    return 2;
  }
  try {
    if (asked.code !== null) return await joinHere(asked.url, asked.code, deps, asked.only);
    return (await check(asked.url, deps)).othersRunner ? JOIN_ONLY_EXIT_CODE : 0;
  } catch (error) {
    if (![Refusal, JoinError, FleetClientError].some((kind) => error instanceof kind)) throw error;
    deps.service.out(messageOf(error));
    return 1;
  }
}

/** Why no runner of this version may open the folder `dataDir`, or null. */
export function dataRefusal(dataDir: string, env: NodeJS.ProcessEnv): string | null {
  const refused = runnerRefusal(dataDir, brandEnv("HOME"), env[brandEnv("HOME")]?.trim() === dataDir);
  if (refused || !dataIsNewer({ dbPath: join(dataDir, "data.sqlite"), homeDir: dataDir })) return refused;
  return (
    `A newer version of ${BRAND.name} than ${BRAND.version} has run on this computer, the desktop app perhaps, and ` +
    "its runner's data can't go back. Update the board first, or open the app here and join from it."
  );
}

/** `port`: the one asked for with the line, rather than the installed service's or the shell's. */
export function defaultDeps(port: string | null): JoinHereDeps {
  const env = { ...ofInstalledService(), ...(port === null ? {} : { [brandEnv("PORT")]: port }) };
  const service = serviceDeps(env);
  const { dataDir } = service;
  return {
    service,
    board: async (url) => (await findBoard(url)).info,
    // Read only now: it makes the runner's folder, which a check must not.
    connect: (args) => runConnectCommand(args, connectDeps(serviceConfigs(env).runner)),
    connection: () => createConnectionFile(dataDir).read(),
    credentialWorks,
    runner: async () => {
      const running = await runningServer(dataDir);
      if (running?.health.role !== "runner") return null;
      const res = await fetch(`${running.url}${CONNECTION_PATH}`, { signal: AbortSignal.timeout(5_000) }).catch(
        () => null,
      );
      return { version: running.health.version, connects: res?.status !== 404 };
    },
    dataRefusal: () => dataRefusal(dataDir, env),
    // As the shell the line is pasted in would take it, which `env` isn't.
    disconnect: connectCommand("stop", dataDir),
    hasCommand: () =>
      [...(env.PATH ?? "").split(delimiter), join(service.userHome, ".local", "bin")].some(
        (dir) => dir !== "" && existsSync(join(dir, SERVER_LAUNCHER_NAME)),
      ),
    cortexPort: Number(env[brandEnv("CORTEX_PORT")]) || DEFAULT_CORTEX_PORT,
  };
}
