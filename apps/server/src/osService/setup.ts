import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BOARDS_SETTINGS_PLACE,
  BRAND,
  DEFAULT_CORTEX_PORT,
  HOSTING_GUIDE_URL,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  standaloneRunner,
  type ServiceSwitches,
} from "@repo/contracts";
import { oldBoardHomeOf, serviceConfigs, serviceRunnerHome } from "../config.ts";
import { connectCommand, defaultDeps as connectDeps, runConnectCommand } from "../cli/connect.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { defaultDeps as serviceDeps, runServiceCommand } from "./cli.ts";
import { withServiceSettings } from "./installedService.ts";
import { readSwitches, writeSwitches } from "./switches.ts";

// `<id>-server setup`: the first run on a computer without the desktop app (docs/guide/install.md#without-the-desktop-app),
// asking what the app's first-run page asks: where Cortex runs. This machine switches on the background service's local
// Cortex, with this machine's runner inside it (ADR 0041). The cloud and somewhere else connect this machine's runner to
// a Cortex elsewhere with a join code, and run the runner alone in the service.

export const SETUP_CHOICES = ["this-machine", "cloud", "elsewhere"] as const;
export type SetupChoice = (typeof SETUP_CHOICES)[number];

export const SETUP_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} setup                         ask where the server runs, at the terminal
  ${SERVER_LAUNCHER_NAME} setup this-machine            run Cortex on this machine, with this machine's runner inside it
  ${SERVER_LAUNCHER_NAME} setup cloud|elsewhere <url> [code]
                                          connect this machine's runner to a Cortex elsewhere, with a code from
                                          its Add machine window (asked for when left out)`;

export interface SetupDeps {
  platform: NodeJS.Platform;
  /** Asks a question at the terminal; null when there is no terminal to ask at. */
  ask: ((question: string) => Promise<string>) | null;
  out: (line: string) => void;
  /** `<id>-server service …` */
  service: (args: string[]) => Promise<number>;
  /** `<id>-server connect …`, which asks for the code itself when it is left out. */
  connect: (args: string[]) => Promise<number>;
  switches: () => ServiceSwitches;
  setSwitches: (switches: ServiceSwitches) => void;
  /** The data dir of the board server this computer ran before Cortex (`oldBoardHomeOf`), when it has one. */
  oldBoard: () => string | null;
  /** `<id>-server old-boards export`: the old boards written to a file for a Cortex elsewhere. */
  exportOld: () => Promise<number>;
  /** The board or Cortex this machine's runner connects to (its connection file), if any. */
  connectedTo: () => { name: string; url: string } | null;
  /** The command that ends that connection, which a plain `connect stop` may not. */
  disconnect: string;
  /** The port this computer's own Cortex listens on, the only address its runner's connection may name. */
  cortexPort: number;
}

const serviceRuns = (platform: NodeJS.Platform) => platform === "linux" || platform === "darwin";

class SetupError extends Error {}

/** The choice and its address and code, from the arguments or the terminal. */
async function choose(args: string[], deps: SetupDeps): Promise<{ choice: SetupChoice; url?: string; code?: string }> {
  const [given, url, code, ...rest] = args;
  if (given !== undefined) {
    const choice = SETUP_CHOICES.find((known) => known === given);
    const remote = choice === "cloud" || choice === "elsewhere";
    if (
      !choice ||
      rest.length > 0 ||
      (choice === "this-machine" && url !== undefined) ||
      (remote && !url && !deps.ask)
    ) {
      throw new SetupError(SETUP_USAGE);
    }
    return { choice, url, code };
  }
  if (!deps.ask) throw new SetupError(SETUP_USAGE);
  deps.out(`Where should ${BRAND.name}'s server, Cortex, run?`);
  deps.out(
    "  1) This machine (recommended): Cortex here, with this machine's runner inside it. Nothing to sign in to.",
  );
  deps.out("  2) In the cloud: host Cortex yourself, then connect this machine to it.");
  deps.out("  3) Somewhere else: a Cortex already running on another machine.");
  const answer = (await deps.ask("Choose 1, 2 or 3 [1]: ")).trim() || "1";
  const choice = ({ "1": "this-machine", "2": "cloud", "3": "elsewhere" } as const)[answer];
  if (!choice) throw new SetupError(`"${answer}" isn't one of them. Nothing was changed.`);
  return { choice };
}

/** Whether `url` is this computer's own Cortex: loopback alone could be a tunnel to a Cortex elsewhere. */
export function ownCortex(url: string, port: number): boolean {
  try {
    const parsed = new URL(url);
    return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) && Number(parsed.port) === port;
  } catch {
    return false;
  }
}

async function thisMachine(deps: SetupDeps): Promise<number> {
  // Cortex here runs its runner on the same data dir, which starts none while it works for a Cortex elsewhere.
  const connected = deps.connectedTo();
  if (connected && !ownCortex(connected.url, deps.cortexPort)) {
    throw new SetupError(
      `This machine's runner works for ${connected.name} at ${connected.url}, and a machine serves one Cortex. ` +
        `To run Cortex here instead, end that first: ${deps.disconnect}, and remove the ` +
        "machine there. Nothing was changed.",
    );
  }
  if (!serviceRuns(deps.platform)) {
    deps.out(
      `There's no background service on ${deps.platform}, so Cortex runs while a terminal runs it: ` +
        `\`${SERVER_LAUNCHER_NAME} --cortex\`. For work overnight, put Cortex on a machine that is always on.`,
    );
    return 0;
  }
  // Installed again whether or not it was: that is what moves a service from before it held Cortex over.
  return deps.service(["install", "--cortex"]);
}

async function elsewhere(choice: SetupChoice, given: string | undefined, code: string | undefined, deps: SetupDeps) {
  if (choice === "cloud") {
    deps.out(
      `Host Cortex first, as the guide says${HOSTING_GUIDE_URL ? `: ${HOSTING_GUIDE_URL}` : " (docs/guide/hosting.md)"}.`,
    );
    deps.out("Then make a code for this machine on it, under Settings › Cortex › Add machine.");
  }
  const url = given ?? (await deps.ask!("Cortex's address: ")).trim();
  if (!url) throw new SetupError("No address given. Nothing was changed.");
  const was = deps.switches();
  // Its runner works for this computer's Cortex: connecting it elsewhere has to end that first.
  if (was.cortex) {
    throw new SetupError(
      `This machine runs its own Cortex, whose runner works for it. Switch that off first, which keeps its data: ` +
        `\`${SERVER_LAUNCHER_NAME} service cortex off\`, then ${deps.disconnect}.`,
    );
  }
  const connected = await deps.connect(code === undefined ? [url] : [url, code]);
  if (connected !== 0) return connected;
  if (!serviceRuns(deps.platform)) {
    deps.out(
      `There's no background service on ${deps.platform}: run \`${SERVER_LAUNCHER_NAME} --runner\` to run tasks.`,
    );
    return 0;
  }
  if (!standaloneRunner(was)) deps.setSwitches({ ...was, runner: true });
  return deps.service(["install"]);
}

/**
 * The boards of the board server this computer ran before Cortex, whose folder nothing changes: this machine's
 * Cortex reads it and brings them in from its Settings; a Cortex elsewhere imports them from a file written here.
 */
async function offerOldBoards(choice: SetupChoice, old: string, deps: SetupDeps): Promise<void> {
  const where = BOARDS_SETTINGS_PLACE;
  if (choice === "this-machine") {
    deps.out(
      `This computer has boards from before Cortex, in ${old}, left as they are. Cortex brings them in with all ` +
        `their history: open http://127.0.0.1:${deps.cortexPort} and go to ${where}.`,
    );
    return;
  }
  deps.out(
    `This computer has boards from before Cortex, in ${old}, left as they are. To bring them to that Cortex, ` +
      `write them to a file and import it there, under ${where}.`,
  );
  const wanted = deps.ask ? !/^n/i.test((await deps.ask("Write the file now? [Y/n] ")).trim()) : false;
  if (!wanted) {
    deps.out(`Write it when you like with \`${SERVER_LAUNCHER_NAME} old-boards export\`.`);
    return;
  }
  await deps.exportOld();
}

/** Runs `setup` and returns the exit code. */
export async function runSetupCommand(args: string[], deps: SetupDeps = defaultDeps()): Promise<number> {
  try {
    const { choice, url, code } = await choose(args, deps);
    const old = deps.oldBoard();
    const exitCode = choice === "this-machine" ? await thisMachine(deps) : await elsewhere(choice, url, code, deps);
    if (old && exitCode === 0) await offerOldBoards(choice, old, deps);
    return exitCode;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    deps.out(error.message);
    return error.message === SETUP_USAGE ? 2 : 1;
  }
}

function defaultDeps(): SetupDeps {
  // Its install then leaves the service the runner, and so the machine, it has.
  const env = withServiceSettings();
  const runnerHome = serviceRunnerHome(env);
  const boardHome = oldBoardHomeOf(env);
  return {
    platform: process.platform,
    ask: process.stdin.isTTY
      ? async (question) => {
          const prompt = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await prompt.question(question);
          } finally {
            prompt.close();
          }
        }
      : null,
    out: (line) => console.log(line),
    service: (args) => runServiceCommand(args, serviceDeps(env)),
    // The service's runner, which never goes by `RUNNER_HOME`: it is the one that has to find the connection.
    connect: (args) => runConnectCommand(args, connectDeps(serviceConfigs(env).runner)),
    connectedTo: () => {
      const connection = createConnectionFile(runnerHome).read();
      return connection ? { name: connection.board.name, url: connection.url } : null;
    },
    disconnect: connectCommand("stop", runnerHome),
    cortexPort: Number(env[brandEnv("CORTEX_PORT")]) || DEFAULT_CORTEX_PORT,
    switches: () => readSwitches(runnerHome),
    setSwitches: (switches) => writeSwitches(runnerHome, switches),
    oldBoard: () =>
      existsSync(join(boardHome, "data.sqlite")) || existsSync(join(boardHome, "server.sqlite")) ? boardHome : null,
    exportOld: async () => (await import("../oldBoards/cli.ts")).runOldBoardsCommand(["export"]),
  };
}
