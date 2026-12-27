import { mkdirSync } from "node:fs";
import { relative } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BRAND,
  CONNECTION_PATH,
  DEFAULT_RUNNER_PORT,
  FLEET_CONNECT_PATH,
  FLEET_DESCRIPTOR_PATH,
  FleetConnectInfo,
  MACHINE_PROTOCOL_VERSION,
  MachineDescriptor,
  OutwardStatus,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  machineProtocolCompatible,
  shellWord,
  type PairedBoard,
} from "@repo/contracts";
import { runnerCommandConfig, runnerCommandHome, serviceRunnerHome, type Config } from "../config.ts";
import { createContext } from "../context.ts";
import { instanceIdOf } from "../instance.ts";
import { createConnectionFile, credentialId } from "../fleet/runner/connectionFile.ts";
import { JoinError, joinBoard } from "../fleet/runner/join.ts";
import { boardAddress, FleetClientError, safeBoardAddresses } from "../fleet/shared/addresses.ts";
import { messageOf } from "../integrations/util.ts";
import { ofInstalledService } from "../osService/installedService.ts";
import { keptEnv } from "../osService/keptEnv.ts";
import { runningServer } from "../serverFile.ts";
import { looksLikeJoinCode } from "../services/access/oneTimeCode.ts";

// `<id>-server connect`: which board this machine connects to (docs/features/fleet.md#a-machine-that-connects-by-itself).
// It writes a file in the runner's data dir, which the running runner follows, so it takes a login on the machine, as
// pairing does, and works whether or not the runner runs.

export const CONNECT_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} connect <url> [code]   connect this machine to the board at that address, with the code its
                                      Add machine window shows. Asks for the code when it is left out. A
                                      credential made there by hand works too, piped in only
  ${SERVER_LAUNCHER_NAME} connect status         the board this machine connects to, and whether it is connected
  ${SERVER_LAUNCHER_NAME} connect stop           stop connecting to it and forget the credential`;

export interface ConnectDeps {
  config: Config;
  /** The code, asked for at a terminal (`shown`: it stays on the screen), or whatever standard input holds. */
  readSecret: () => Promise<{ secret: string; shown: boolean }>;
  out: (line: string) => void;
  /** How long to wait for the running runner to connect. */
  waitMs?: number;
}

/** A `connect` command to tell the user to run on the runner in `homeDir`, which a plain one may not go to. */
export function connectCommand(args: string, homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const command = `\`${SERVER_LAUNCHER_NAME} connect ${args}\``;
  return relative(runnerCommandHome(env), homeDir) === ""
    ? command
    : `${command} with ${brandEnv("HOME")} set to ${homeDir}`;
}

/** How to start the runner in the config's folder, which the background service may not run. */
function howToStart({ homeDir, port }: Config): string {
  const service = ofInstalledService();
  const home = brandEnv("HOME");
  if (relative(serviceRunnerHome(service), homeDir) !== "") {
    return (
      `It does so once the runner in ${homeDir} runs, which isn't the background service's. Start it with ` +
      `\`${SERVER_LAUNCHER_NAME} --runner\`, with ${home} set to ${homeDir} and ${brandEnv("PORT")} to ${port}.`
    );
  }
  // An install gives the service the settings of the shell it runs in, so the command brings those that shell lacks.
  // Where the shell names another runner, that includes the defaults the service was left on.
  const defaults = { [home]: homeDir, [brandEnv("PORT")]: `${DEFAULT_RUNNER_PORT}`, [brandEnv("BIND")]: "loopback" };
  const settings = {
    ...Object.fromEntries(Object.entries(defaults).filter(([key]) => process.env[key]?.trim())),
    ...keptEnv(service),
  };
  const missing = Object.entries(settings).filter(([key, value]) => process.env[key] !== value);
  const given = missing.map(([key, value]) => `${key}=${shellWord(value)} `).join("");
  return `It does so once the runner runs here: \`${given}${SERVER_LAUNCHER_NAME} service install\` starts it.`;
}

/** A refusal to say to the user, as it stands. */
class ConnectError extends Error {}
class CredentialRefused extends ConnectError {}

async function boardAt(url: string, token: string): Promise<FleetConnectInfo> {
  let last: unknown;
  for (const origin of await safeBoardAddresses(url)) {
    let res: Response;
    try {
      res = await fetch(`${origin}${FLEET_CONNECT_PATH}`, {
        headers: { authorization: `Bearer ${token}` },
        // Followed, it would carry the credential to an address nobody checked.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      last = error;
      continue;
    }
    if (res.status === 401)
      throw new CredentialRefused(
        "The board doesn't accept that credential. Was it copied whole, revoked, or left unused for 10 minutes?",
      );
    if (res.status === 403)
      throw new ConnectError("The board refused. Is the credential one for a machine (the kind `runner`)?");
    const info = res.ok ? FleetConnectInfo.safeParse(await res.json().catch(() => null)) : null;
    if (!info?.success || info.data.id !== BRAND.id) {
      throw new ConnectError(
        `${origin} isn't a ${BRAND.name} board that machines can connect to (it answered ${res.status}).`,
      );
    }
    return info.data;
  }
  throw new ConnectError(`Nothing answers at ${url}${last ? ` (${messageOf(last)})` : ""}.`);
}

/** Whether the board a machine connects to still takes its credential, asked where it is saved for; null when it can't say. */
export async function credentialWorks({ url, token }: { url: string; token: string }): Promise<boolean | null> {
  try {
    await boardAt(url, token);
    return true;
  } catch (error) {
    if (error instanceof CredentialRefused) return false;
    if (error instanceof ConnectError || error instanceof FleetClientError) return null;
    throw error;
  }
}

/**
 * What this machine calls itself: asked of the runner that runs here, or read from its database. Never both: the
 * desktop app's runner may be of another version, whose database this one would migrate under it.
 */
async function thisMachine(config: Config): Promise<{ name: string }> {
  const running = await runningServer(config.homeDir);
  if (running?.health.role === "runner") {
    const res = await fetch(`${running.url}${FLEET_DESCRIPTOR_PATH}`, { signal: AbortSignal.timeout(5_000) }).catch(
      () => null,
    );
    const descriptor = res?.ok ? MachineDescriptor.safeParse(await res.json().catch(() => null)) : null;
    if (descriptor?.success) return { name: descriptor.data.name };
    if (running.health.version !== BRAND.version) {
      throw new ConnectError(`The runner at ${running.url} doesn't say what this machine is called. Try again.`);
    }
  }
  const ctx = createContext({ ...config, pollers: false });
  try {
    return { name: ctx.services.settings.get().machineName };
  } finally {
    ctx.db.close();
  }
}

/** What the runner on this data dir says of its connection; null when none runs, or its API wants a token we lack. */
async function runnerStatus(config: Config): Promise<OutwardStatus | null> {
  const running = await runningServer(config.homeDir);
  if (running?.health.role !== "runner") return null;
  const res = await fetch(`${running.url}${CONNECTION_PATH}`, {
    ...(config.token ? { headers: { authorization: `Bearer ${config.token}` } } : {}),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  return res?.ok ? (OutwardStatus.safeParse(await res.json().catch(() => null)).data ?? null) : null;
}

/**
 * A credential is `<id>.<secret>` and no code has a dot, so one is never taken for the other, whichever way it came.
 * Anything else is neither, and is said to be before it is sent anywhere.
 */
function kindOf(secret: string): "credential" | "code" {
  if (secret.includes(".")) return "credential";
  if (looksLikeJoinCode(secret)) return "code";
  throw new ConnectError(
    "That isn't a code. It is eight letters and digits, such as K7P4-9QXM, and the board shows it under Add machine.",
  );
}

async function connect(url: string, given: string | undefined, deps: ConnectDeps): Promise<number> {
  const { config, readSecret, out, waitMs = 15_000 } = deps;
  if (given !== undefined && kindOf(given) === "credential") {
    // Not repeated here: the less of it on the screen, the better.
    throw new ConnectError(
      "That is a credential, not a code, and everyone on this computer can read a command's arguments. Revoke it on " +
        "the board, and use a code from its Add machine window. A script gives a credential from standard input.",
    );
  }
  const file = createConnectionFile(config.homeDir);
  // Before asking for anything: an address it won't be sent to shouldn't cost the user a code.
  await safeBoardAddresses(url);
  const read = given === undefined ? await readSecret() : null;
  const secret = given ?? read?.secret.trim();
  if (read?.shown && secret?.includes(".")) {
    throw new ConnectError(
      "That is a credential, not a code, and it stays on this screen. Revoke it on the board, and use a code from its " +
        "Add machine window. A script gives a credential from standard input.",
    );
  }
  if (!secret) {
    throw new ConnectError(
      `No code given. Make one on the board under Add machine, then run ${connectCommand(`${url} <code>`, config.homeDir)}.`,
    );
  }
  // Only now: `status` and `stop` never make the folder, nor does a call that ends before this.
  mkdirSync(config.homeDir, { recursive: true });
  const { name } = await thisMachine(config);
  const requireSameBoard = (instanceId: string): void => {
    const other = file.read()?.board;
    if (!other || other.instanceId === instanceId) return;
    throw new ConnectError(
      `This machine already works for another board (${other.name}), and a machine serves one. End that first: ` +
        `${connectCommand("stop", config.homeDir)}.`,
    );
  };

  let joined: { token: string; board: PairedBoard; name: string; protocolVersion: number };
  if (kindOf(secret) === "code") {
    joined = await joinBoard(url, {
      code: secret,
      machine: { instanceId: instanceIdOf(config.homeDir), name },
      admit: requireSameBoard,
      // Only to the address it is saved for: any address can answer with the board's instance id, which is public. At
      // another one, the board refuses a join again while the credential works, and says to revoke it first.
      credential: (instanceId) => {
        const current = file.read();
        return current?.board.instanceId === instanceId && current.url === boardAddress(url) ? current.token : null;
      },
    });
  } else {
    const { board, protocolVersion, device } = await boardAt(url, secret);
    requireSameBoard(board.instanceId);
    joined = { token: secret, board, name: device.name, protocolVersion };
  }
  const { token, board, protocolVersion } = joined;
  file.write({ url: boardAddress(url), token, board });
  out(`This machine connects to ${board.name} from now on, as ${joined.name}.`);
  if (!machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, protocolVersion)) {
    out(
      `Its version and this one can't work together yet (protocol ${protocolVersion} and ${MACHINE_PROTOCOL_VERSION}): update the older one.`,
    );
  }

  const deadline = Date.now() + waitMs;
  let seen: OutwardStatus | null = null;
  for (;;) {
    seen = await runnerStatus(config);
    if (!seen) {
      out(howToStart(config));
      out("Start it within 10 minutes: a new credential that no machine has connected with by then stops working.");
      return 0;
    }
    // Still about the last connection until the runner has read the file again.
    const ours = seen.credential === credentialId(token);
    if (ours && seen.state === "connected") {
      out("Connected.");
      return 0;
    }
    if ((ours && seen.state === "waiting") || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  out(`Not connected yet${seen.error ? `: ${seen.error}` : ""}. It keeps trying by itself.`);
  return 1;
}

async function status({ config, out }: ConnectDeps): Promise<number> {
  const connection = createConnectionFile(config.homeDir).read();
  if (!connection) {
    out("This machine connects to no board.");
    return 1;
  }
  out(`Board: ${connection.board.name} at ${connection.url}`);
  const now = await runnerStatus(config);
  if (!now) out("Runner: not running here, or its API can't be read");
  else if (now.state === "connected") out(`Connected since ${now.since}`);
  else if (now.state === "waiting") out(`Not connected: ${now.error} The next try is at ${now.retryAt}.`);
  else out("Connecting");
  return now?.state === "connected" ? 0 : 1;
}

function stop({ config, out }: ConnectDeps): number {
  const file = createConnectionFile(config.homeDir);
  const connection = file.read();
  if (!connection) {
    out("This machine connects to no board.");
    return 0;
  }
  file.remove();
  out(`This machine no longer connects to ${connection.board.name}.`);
  out("The board still lists it, with the tasks it holds: remove it there too, which revokes its credential.");
  return 0;
}

/** Runs a `connect` command on the runner's data dir and returns the exit code. */
export async function runConnectCommand(args: string[], deps: ConnectDeps = defaultDeps()): Promise<number> {
  const [what, ...rest] = args;
  const known = what === "status" || what === "stop";
  if (what === undefined || what.startsWith("-") || rest.length > (known ? 0 : 1)) {
    deps.out(CONNECT_USAGE);
    return 2;
  }
  try {
    if (what === "status") return await status(deps);
    if (what === "stop") return stop(deps);
    return await connect(what, rest[0], deps);
  } catch (error) {
    if (![ConnectError, JoinError, FleetClientError].some((kind) => error instanceof kind)) throw error;
    deps.out(messageOf(error));
    return 1;
  }
}

/** Asks for the code at a terminal; from a pipe, reads all of it. */
async function askForCode(): Promise<{ secret: string; shown: boolean }> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return { secret: Buffer.concat(chunks).toString("utf8"), shown: false };
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return { secret: await prompt.question("The code the board shows under Add machine: "), shown: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ABORT_ERR")
      throw new ConnectError("Cancelled. Nothing was changed.");
    throw error;
  } finally {
    prompt.close();
  }
}

/** `config`: the runner it is about, when the caller has chosen it; else the one the environment names. */
export const defaultDeps = (config: Config = runnerCommandConfig()): ConnectDeps => ({
  config,
  readSecret: askForCode,
  out: (line) => console.log(line),
});
