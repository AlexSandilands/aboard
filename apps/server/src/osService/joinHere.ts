import { join } from "node:path";
import {
  BRAND,
  DEFAULT_CORTEX_PORT,
  JOIN_HERE_COMMAND,
  JOIN_ONLY_EXIT_CODE,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  standaloneRunner,
} from "@repo/contracts";
import { connectCommand, defaultDeps as connectDeps, runConnectCommand } from "../cli/connect.ts";
import { runnerRefusal } from "../boards/legacyFolder.ts";
import { serviceConfigs } from "../config.ts";
import { createConnectionFile, type StoredConnection } from "../fleet/runner/connectionFile.ts";
import { JoinError, findBoard } from "../fleet/runner/join.ts";
import { FleetClientError } from "../fleet/shared/addresses.ts";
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
  /** The version of the runner that runs here, or null. */
  runnerVersion: () => Promise<string | null>;
  /** Why no runner of this version may open the runner's folder, or null. */
  dataRefusal: () => string | null;
  /** The command that ends the connection. */
  disconnect: string;
  cortexPort: number;
}

/** Why this computer can't join, in words for the person who pasted the line. */
class Refusal extends Error {}

/** A runner that runs here and isn't the service's: the desktop app's, or one started by hand. */
const othersRunner = async ({ service }: JoinHereDeps): Promise<string | null> => {
  const url = await service.runnerUrl();
  return url && !serviceRunning(service) ? url : null;
};

/** Throws a Refusal when this computer may not join the board at `url`. Changes nothing. */
async function check(url: string, deps: JoinHereDeps): Promise<{ othersRunner: string | null }> {
  const { service } = deps;
  const connection = deps.connection();
  if (
    service.switches().cortex ||
    (await service.cortexUrl()) ||
    (connection && ownCortex(connection.url, deps.cortexPort))
  ) {
    throw new Refusal(
      `This computer runs its own ${BRAND.name} server, Cortex, and is a machine of that one already. To make it a ` +
        "machine of another, first choose the other in the desktop app, with Where the server runs… in its tray menu. " +
        `Without the app: \`${SERVER_LAUNCHER_NAME} service cortex off\`, which keeps its data, then ${deps.disconnect}.`,
    );
  }
  const board = await deps.board(url);
  if (connection && connection.board.instanceId !== board.instanceId) {
    throw new Refusal(
      `This computer already works for another board, ${connection.board.name} at ${connection.url}, and a machine ` +
        `serves one. End that first: remove this machine there, in Settings › Cortex, or run ${deps.disconnect}.`,
    );
  }
  const other = await othersRunner(deps);
  if (other) return { othersRunner: other };
  const cant = deps.dataRefusal() ?? cantInstall(service);
  if (cant) throw new Refusal(cant);
  return { othersRunner: null };
}

async function joinHere(url: string, code: string, deps: JoinHereDeps): Promise<number> {
  const { service } = deps;
  const { othersRunner: other } = await check(url, deps);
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
  const before = deps.connection()?.token;
  const joined = await deps.connect([url, code]);
  if (joined !== 0 && deps.connection()?.token === before) {
    service.out(
      `This computer hasn't joined.${other ? "" : " Its runner is installed and waits."} With a new code from the Add ` +
        "machine window, paste the line again.",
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
    runnerVersion: async () => (await runningServer(dataDir))?.health.version ?? null,
    dataRefusal: () => {
      const refused = runnerRefusal(dataDir, brandEnv("HOME"), env[brandEnv("HOME")]?.trim() === dataDir);
      if (refused || !dataIsNewer({ dbPath: join(dataDir, "data.sqlite"), homeDir: dataDir })) return refused;
      return (
        `A newer version of ${BRAND.name} than ${BRAND.version} has run on this computer, the desktop app perhaps, and ` +
        "its runner's data can't go back. Update the board first, or open the app here and join from it."
      );
    },
    disconnect: connectCommand("stop", dataDir, env),
    cortexPort: Number(env[brandEnv("CORTEX_PORT")]) || DEFAULT_CORTEX_PORT,
  };
}
