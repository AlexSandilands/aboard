import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { BRAND, SERVER_LAUNCHER_NAME, SYSTEMD_UNIT, brandEnv } from "@repo/contracts";
import { app, utilityProcess } from "electron";
import { serviceRuns, startService } from "./service.ts";
import { LogTail, isOwnHealth } from "./shell.logic.ts";

export interface BoardServer {
  /** Base URL of the API/MCP server. */
  url: string;
  /** False when we attached to a server someone else started (e.g. `pnpm dev`); we never stop that one. */
  owned: boolean;
  /** Not ours because the machine's background service runs it, as the user chose. */
  fromService: boolean;
  stop(): Promise<void>;
}

export interface ServerOptions {
  port: number;
  /** Bundled server entry (`server.mjs`). */
  bundle: string;
  /** Built web app, or null to keep the server's own default (the repo's `apps/web/dist`). */
  webDist: string | null;
  /** Never start a server; `pnpm desktop` starts the dev server and waits for it before launching us. */
  attachOnly: boolean;
  /** Called if a server we own dies after startup. */
  onUnexpectedExit(details: string): void;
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

async function probe(url: string): Promise<"ours" | "other" | "none"> {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    return isOwnHealth(await res.json().catch(() => null)) ? "ours" : "other";
  } catch {
    return "none";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects to the board server: reuses one already answering on the port (two servers on one SQLite
 * file would fight), or the background service's when that runs one, otherwise runs the bundled server in an Electron utilityProcess.
 */
export async function connectServer(options: ServerOptions): Promise<BoardServer> {
  const url = `http://127.0.0.1:${options.port}`;
  const fromService = !options.attachOnly && serviceRuns("server");
  const attached: BoardServer = { url, owned: false, fromService, stop: async () => {} };

  const found = await probe(url);
  if (found === "ours") return attached;
  if (found === "other") {
    throw new ServerStartError(`Port ${options.port} is in use by another application.`, "");
  }
  if (options.attachOnly) {
    throw new ServerStartError(`No ${BRAND.name} dev server on ${url}. Start the app with \`pnpm desktop\`.`, "");
  }
  if (fromService) {
    await waitForService(url);
    return attached;
  }
  return spawnServer(url, options);
}

/** Starts the service if it doesn't run, and waits for its local server. One of ours would be a second on its data. */
async function waitForService(url: string): Promise<void> {
  const error = await startService();
  const deadline = Date.now() + READY_TIMEOUT_MS;
  if (error === null) {
    while (Date.now() < deadline) {
      if ((await probe(url)) === "ours") return;
      await sleep(250);
    }
  }
  throw new ServerStartError(
    `This machine's background service runs the local server, which ${
      error === null ? `isn't answering on ${url}` : "couldn't be started"
    }. Look at its log, or switch it off there to let the app run its own: ${SERVER_LAUNCHER_NAME} service server off`,
    error ?? `journalctl --user -u ${SYSTEMD_UNIT}`,
  );
}

function spawnServer(url: string, options: ServerOptions): Promise<BoardServer> {
  const tail = new LogTail();
  const logPath = join(app.getPath("logs"), "server.log");
  const log = createWriteStream(logPath, { flags: "a" });
  log.write(`\n--- ${new Date().toISOString()} starting ${options.bundle}\n`);

  const child = utilityProcess.fork(options.bundle, [], {
    serviceName: `${BRAND.name} server`,
    stdio: "pipe",
    env: {
      ...process.env,
      [brandEnv("PORT")]: String(options.port),
      ...(options.webDist ? { [brandEnv("WEB_DIST")]: options.webDist } : {}),
      // The server's own node:sqlite warning is noise in our log.
      NODE_NO_WARNINGS: "1",
    },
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
      if ((message as { type?: unknown } | null)?.type !== "ready") return;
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
      else if (!stopping) options.onUnexpectedExit(report());
    });
  });
}
