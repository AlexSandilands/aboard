import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { BRAND, SERVER_LAUNCHER_NAME, SYSTEMD_UNIT, brandEnv } from "@repo/contracts";
import { app, utilityProcess } from "electron";
import { withEnv, type ManagedServer } from "./localServer.logic.ts";
import { serviceHolds, serviceRuns, serviceStopped, startService } from "./service.ts";
import { LogTail, isOwnHealth } from "./shell.logic.ts";

export interface BoardServer {
  /** Base URL of the API/MCP server. */
  url: string;
  /** False when we attached to a server someone else started (e.g. `pnpm dev`'s Cortex); we never stop that one. */
  owned: boolean;
  /** Not ours because the machine's background service runs it, as the user chose. */
  fromService: boolean;
  stop(): Promise<void>;
}

export interface ServerOptions {
  /** Which server: this computer's Cortex, or its runner alone (localServer.logic.ts). */
  server: ManagedServer;
  /** Bundled server entry (`server.mjs`). */
  bundle: string;
  /** Built web app, or null to keep the server's own default (the repo's `apps/web/dist`). */
  webDist: string | null;
  /** Never start a server: in development `pnpm dev` (or the sandbox) runs the Cortex, and the app waits for it. */
  attachOnly: boolean;
  /** Called if a server we own dies after startup. */
  onUnexpectedExit(details: string): void;
  /** Called once a Cortex we own has stopped because the whole server moved to `url` (ADR 0043). */
  onServerMoved?(url: string): void;
}

export class ServerStartError extends Error {
  constructor(
    message: string,
    readonly logs: string,
  ) {
    super(message);
  }
}

const READY_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;

/** What answers on `url`: our server in `role`, an older version's board server, something else, or nothing. */
async function probe(url: string, role: ManagedServer["role"]): Promise<"ours" | "older" | "other" | "none"> {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body: unknown = await res.json().catch(() => null);
    if (isOwnHealth(body, role)) return "ours";
    return isOwnHealth(body, "board") ? "older" : "other";
  } catch {
    return "none";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects to this computer's server (its Cortex or the runner, as `options.server` says): reuses one already
 * answering on the port (two servers on one SQLite file would fight), or the background service's when that runs one,
 * otherwise runs the bundled server in an Electron utilityProcess.
 */
export async function connectServer(options: ServerOptions): Promise<BoardServer> {
  const { port, role, servicePart, name } = options.server;
  const url = `http://127.0.0.1:${port}`;
  // Its server still answers while it stops: attached to, it would be gone a moment later.
  if (!options.attachOnly) await serviceStopped();
  const fromService = !options.attachOnly && serviceHolds(servicePart);
  const attached: BoardServer = { url, owned: false, fromService, stop: async () => {} };

  const found = await probe(url, role);
  if (found === "ours") return attached;
  if (found === "older" || found === "other") {
    const what = found === "older" ? `an older version of ${BRAND.name}'s server` : "another application";
    throw new ServerStartError(`Port ${port} is in use by ${what}, so the ${name} can't start there.`, "");
  }
  if (options.attachOnly) {
    throw new ServerStartError(
      `No ${BRAND.name} ${name} answers on ${url}. In development the app only attaches to the one \`pnpm dev\` or ` +
        `the sandbox runs: start the app with \`pnpm desktop\` or \`pnpm sandbox --desktop\`.`,
      "",
    );
  }
  if (fromService) {
    await waitForService(url, options.server);
    return attached;
  }
  return spawnServer(url, options);
}

/** Starts the service if it doesn't run, and waits for its server. One of ours would be a second on its data. */
async function waitForService(url: string, { role, servicePart, name }: ManagedServer): Promise<void> {
  const error = await startService();
  // The runner may be the one inside the service's Cortex.
  const part = serviceRuns(servicePart) ? servicePart : "cortex";
  const deadline = Date.now() + READY_TIMEOUT_MS;
  if (error === null) {
    while (Date.now() < deadline) {
      if ((await probe(url, role)) === "ours") return;
      await sleep(250);
    }
  }
  throw new ServerStartError(
    `This machine's background service runs the ${name}, which ${
      error === null ? `isn't answering on ${url}` : "couldn't be started"
    }. Look at its log, or switch it off there to let the app run its own: ${SERVER_LAUNCHER_NAME} service ${part} off`,
    error ?? `journalctl --user -u ${SYSTEMD_UNIT}`,
  );
}

function spawnServer(url: string, options: ServerOptions): Promise<BoardServer> {
  const tail = new LogTail();
  const logPath = join(app.getPath("logs"), "server.log");
  const log = createWriteStream(logPath, { flags: "a" });
  log.write(`\n--- ${new Date().toISOString()} starting ${options.bundle}\n`);

  const child = utilityProcess.fork(options.bundle, options.server.args, {
    serviceName: `${BRAND.name} ${options.server.name}`,
    stdio: "pipe",
    env: withEnv(process.env, {
      ...options.server.env,
      ...(options.webDist && options.server.role !== "runner" ? { [brandEnv("WEB_DIST")]: options.webDist } : {}),
      // The server's own node:sqlite warning is noise in our log.
      NODE_NO_WARNINGS: "1",
    }),
  });
  let logEnded = false;
  log.on("error", (error) => console.error(`[${BRAND.id}] server log:`, error));
  const capture = (chunk: Buffer) => {
    if (!logEnded) log.write(chunk);
    tail.push(chunk.toString("utf8"));
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  // "exit" can arrive before the last piped output (often the crash's stack trace), so the exit handler
  // waits, briefly, for the streams to close. Listen from the start in case they close first.
  const streamsClosed = Promise.all(
    [child.stdout, child.stderr].map(
      (stream) => new Promise<void>((resolve) => (stream ? stream.once("close", resolve) : resolve())),
    ),
  );

  const report = () => `${tail.toString()}

Full log: ${logPath}`;
  let ready = false;
  let stopping = false;
  let movedTo: string | null = null;
  const exited = new Promise<number>((resolve) => child.once("exit", resolve));

  const server: BoardServer = {
    url,
    owned: true,
    fromService: false,
    async stop() {
      if (stopping) return;
      stopping = true;
      // A graceful stop checkpoints the SQLite WAL; kill() would skip that on Windows.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess, not window.postMessage
      child.postMessage("shutdown");
      const timedOut = await Promise.race([exited.then(() => false), sleep(STOP_TIMEOUT_MS).then(() => true)]);
      if (timedOut) {
        child.kill();
        // Resolve only once the process is gone, so the port is free for whoever starts the next server.
        await exited;
      }
    },
  };

  return new Promise<BoardServer>((resolve, reject) => {
    const fail = (message: string) => reject(new ServerStartError(message, report()));
    const timer = setTimeout(() => {
      fail(`The server did not start within ${READY_TIMEOUT_MS / 1000}s.`);
      child.kill();
    }, READY_TIMEOUT_MS);
    child.on("message", (message: unknown) => {
      const said = message as { type?: unknown; url?: unknown } | null;
      // The server moved away (run.ts `stopHere`): it stops next, and that is no crash.
      if (said?.type === "server-moved" && typeof said.url === "string") movedTo = said.url;
      if (said?.type !== "ready") return;
      clearTimeout(timer);
      ready = true;
      resolve(server);
    });
    child.once("exit", async (code) => {
      clearTimeout(timer);
      await Promise.race([streamsClosed, sleep(1000)]);
      logEnded = true;
      log.end(`--- exited with code ${code}
`);
      if (!ready) fail(`The server exited during startup (code ${code}).`);
      else if (!stopping && movedTo && options.onServerMoved) options.onServerMoved(movedTo);
      else if (!stopping) options.onUnexpectedExit(report());
    });
  });
}

/** What a one-shot command of the bundled server printed, and how it ended. */
export interface BundleCommandResult {
  code: number | null;
  output: string;
}

const COMMAND_TIMEOUT_MS = 60_000;

/**
 * Runs one of the bundled server's own commands, such as `connect <url> <code>`, and waits for it to end: the app joins
 * this computer's runner as the command line would, so both keep the same file in the runner's data dir.
 */
export function runBundleCommand(
  bundle: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = COMMAND_TIMEOUT_MS,
  /** Ends it early, with SIGTERM. */
  signal?: AbortSignal,
): Promise<BundleCommandResult> {
  const child = utilityProcess.fork(bundle, args, {
    serviceName: `${BRAND.name} ${args[0] ?? "command"}`,
    stdio: "pipe",
    env: withEnv(process.env, { ...env, NODE_NO_WARNINGS: "1" }),
  });
  let output = "";
  const capture = (chunk: Buffer) => (output += chunk.toString("utf8"));
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  // As for the server: "exit" can come before the last output, which callers read (`connect status`'s address).
  const streamsClosed = Promise.all(
    [child.stdout, child.stderr].map(
      (stream) => new Promise<void>((resolve) => (stream ? stream.once("close", resolve) : resolve())),
    ),
  );
  return new Promise((resolve) => {
    const end = () => child.kill();
    const timer = setTimeout(end, timeoutMs);
    if (signal?.aborted) end();
    signal?.addEventListener("abort", end, { once: true });
    child.once("exit", async (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      await Promise.race([streamsClosed, sleep(1000)]);
      resolve({ code, output: output.trim() });
    });
  });
}
