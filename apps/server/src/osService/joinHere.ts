import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  BRAND,
  DEFAULT_CORTEX_PORT,
  JOIN_HERE_COMMAND,
  JOIN_ONLY_EXIT_CODE,
  SERVER_LAUNCHER_NAME,
  brandEnv,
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
  serviceRunning,
  withServiceSettings,
  type ServiceDeps,
} from "./cli.ts";
import { ownCortex } from "./setup.ts";
import { dataIsNewer } from "./supervisor.ts";

// `<id>-server join-here`: what `install-runner.sh --join` leaves to the release it has just downloaded
// (docs/features/fleet.md#one-line-that-installs-and-joins). The line is pasted on a computer in any state, so `--check`
// says first whether it may join, changing nothing; joining then installs only what is missing, and uses the code last.

const USAGE = `Usage: ${SERVER_LAUNCHER_NAME} ${JOIN_HERE_COMMAND} --check <url> | <url> <code>`;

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
  /** The version of the runner that runs here, or null. */
  runnerVersion: () => Promise<string | null>;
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
  return url && !serviceRunning(service) ? url : null;
};

const IN_THE_APP = "in the desktop app, with Where the server runs… in its tray menu";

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

/**
 * Throws a Refusal when this computer may not join the board at `url`, or has nothing to do for it. Changes nothing.
 * With `bound` it is joined already and only its runner is missing.
 */
async function check(url: string, deps: JoinHereDeps): Promise<{ othersRunner: string | null; bound: Served | null }> {
  const { service } = deps;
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
  if (other) return { othersRunner: other, bound: null };
  const cant = deps.dataRefusal() ?? cantInstall(service);
  if (cant) throw new Refusal(cant);
  return { othersRunner: null, bound };
}

async function joinHere(url: string, code: string, deps: JoinHereDeps): Promise<number> {
  const { service } = deps;
  const { othersRunner: other, bound } = await check(url, deps);
  if (other) {
    service.out(`A runner is running here already at ${other}, the desktop app's perhaps, so that one joins.`);
    service.out("This computer is connected while that runner runs: no background service is installed beside it.");
  } else {
    const switches = service.switches();
    if (!standaloneRunner(switches)) service.setSwitches({ ...switches, runner: true });
    // One that runs this version already is left alone: starting it again would end what runs on it.
    const current = serviceRunning(service) && (await deps.runnerVersion()) === BRAND.version;
    if (!current && (await runServiceCommand(["install"], service)) !== 0) {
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
  }
  return joined;
}

/** Runs `join-here` and returns the exit code. */
export async function runJoinHereCommand(args: string[], deps: JoinHereDeps = defaultDeps()): Promise<number> {
  const [first, second, ...rest] = args;
  if (!first || !second || rest.length > 0) {
    deps.service.out(USAGE);
    return 2;
  }
  try {
    if (first !== "--check") return await joinHere(first, second, deps);
    return (await check(second, deps)).othersRunner ? JOIN_ONLY_EXIT_CODE : 0;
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

function defaultDeps(): JoinHereDeps {
  const env = withServiceSettings();
  const service = serviceDeps(env);
  const { dataDir } = service;
  return {
    service,
    board: async (url) => (await findBoard(url)).info,
    // Read only now: it makes the runner's folder, which a check must not.
    connect: (args) => runConnectCommand(args, connectDeps(serviceConfigs(env).runner)),
    connection: () => createConnectionFile(dataDir).read(),
    credentialWorks,
    runnerVersion: async () => (await runningServer(dataDir))?.health.version ?? null,
    dataRefusal: () => dataRefusal(dataDir, env),
    disconnect: connectCommand("stop", dataDir, env),
    hasCommand: () =>
      [...(env.PATH ?? "").split(delimiter), join(service.userHome, ".local", "bin")].some(
        (dir) => dir !== "" && existsSync(join(dir, SERVER_LAUNCHER_NAME)),
      ),
    cortexPort: Number(env[brandEnv("CORTEX_PORT")]) || DEFAULT_CORTEX_PORT,
  };
}
