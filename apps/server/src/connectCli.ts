import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import {
  BRAND,
  CONNECTION_PATH,
  FLEET_CONNECT_PATH,
  FleetConnectInfo,
  MACHINE_PROTOCOL_VERSION,
  OutwardStatus,
  SERVER_LAUNCHER_NAME,
  machineProtocolCompatible,
  type PairedBoard,
} from "@repo/contracts";
import { loadConfig, type Config } from "./config.ts";
import { createContext } from "./context.ts";
import { createConnectionFile, credentialId } from "./integrations/fleet/connectionFile.ts";
import { FleetClientError, safeOrigins } from "./integrations/fleetClient.ts";
import { messageOf } from "./integrations/util.ts";
import { runningServer } from "./serverFile.ts";

// `<id>-server connect`: which board this machine connects to (docs/features/fleet.md#a-machine-that-connects-by-itself).
// It writes a file in the runner's data dir, which the running runner follows, so it takes a login on the machine, as
// pairing does, and works whether or not the runner runs.

export const CONNECT_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} connect <url>    connect this machine to the board at that address, with a credential
                                made for it there. Asks for the credential, or reads it from standard input
  ${SERVER_LAUNCHER_NAME} connect status   the board this machine connects to, and whether it is connected
  ${SERVER_LAUNCHER_NAME} connect stop     stop connecting to it and forget the credential`;

export interface ConnectDeps {
  config: Config;
  /** The credential, asked for or read from standard input. Never an argument, which other users of the machine see. */
  readCredential: () => Promise<string>;
  out: (line: string) => void;
  /** How long to wait for the running runner to connect. */
  waitMs?: number;
}

/** A refusal to say to the user, as it stands. */
class ConnectError extends Error {}

async function boardAt(url: string, token: string): Promise<FleetConnectInfo> {
  let last: unknown;
  for (const origin of await safeOrigins(url)) {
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
      throw new ConnectError("The board doesn't accept that credential. Was it copied whole, or revoked?");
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

/** The board this machine is paired with, from the runner's database; null when there is none. */
function pairedBoard(config: Config): PairedBoard | null {
  const ctx = createContext({ ...config, pollers: false });
  try {
    return ctx.services.fleetAuth.pairings()[0]?.board ?? null;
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

async function connect(url: string, { config, readCredential, out, waitMs = 15_000 }: ConnectDeps): Promise<number> {
  const file = createConnectionFile(config.homeDir);
  // Before asking for anything: an address it won't be sent to shouldn't cost the user a credential.
  await safeOrigins(url);
  const token = (await readCredential()).trim();
  if (!token) throw new ConnectError("No credential given.");
  const { board, protocolVersion, device } = await boardAt(url, token);

  const other = [file.read()?.board, pairedBoard(config)].find((b) => b && b.instanceId !== board.instanceId);
  if (other) {
    throw new ConnectError(
      `This machine already works for another board (${other.name}), and a machine serves one. End that first: ` +
        `\`${SERVER_LAUNCHER_NAME} connect stop\`, or \`${SERVER_LAUNCHER_NAME} pair revoke --all\`.`,
    );
  }
  file.write({ url: new URL(url).origin, token, board });
  out(`This machine connects to ${board.name} from now on, as ${device.name}.`);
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
      out(`It does so once the runner runs here: \`${SERVER_LAUNCHER_NAME} service install\` starts it.`);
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
  if (what === undefined || what.startsWith("-") || rest.length > 0) {
    deps.out(CONNECT_USAGE);
    return 2;
  }
  try {
    if (what === "status") return await status(deps);
    if (what === "stop") return stop(deps);
    return await connect(what, deps);
  } catch (error) {
    if (!(error instanceof ConnectError) && !(error instanceof FleetClientError)) throw error;
    deps.out(error.message);
    return 1;
  }
}

/** Asks without showing what is typed; from a pipe, reads all of it. */
async function promptForCredential(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  process.stdout.write("The machine's credential, as the board showed it: ");
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true });
  try {
    return await prompt.question("");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ABORT_ERR")
      throw new ConnectError("Cancelled. Nothing was changed.");
    throw error;
  } finally {
    prompt.close();
    process.stdout.write("\n");
  }
}

const defaultDeps = (): ConnectDeps => ({
  config: loadConfig(process.env, ["--runner"]),
  readCredential: promptForCredential,
  out: (line) => console.log(line),
});
