/**
 * Checks that the app quits with code 0, after the server it runs has, however it is told to: SIGTERM to its main
 * process, SIGTERM to its whole process group (what `systemctl stop` does, which takes Chromium's GPU process with it),
 * and an ordinary quit. It is the real app with a Cortex of its own, on a throwaway home and free ports, with no display.
 * That leaves out the tray icon and window buttons (writeCheckedMain). Linux only. Needs `pnpm desktop:build` first, for
 * the server and the web app; the shell itself is built again here.
 *
 *   pnpm --filter @repo/desktop quit-check [main|group|quit …] [--times <n>] [--hold <ms>]
 *
 * `--hold` is how long the server is kept from stopping (2000), so the app waits for it as it does for a busy one.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BRAND, brandEnv } from "@repo/contracts";

const WAYS = ["main", "group", "quit"] as const;
type Way = (typeof WAYS)[number];

const root = fileURLToPath(new URL("../", import.meta.url));
const START_TIMEOUT_MS = 60_000;
const QUIT_TIMEOUT_MS = 30_000;
/** For the window to have loaded the board, so its processes are all up. */
const SETTLE_MS = 2000;

/** What the checked app prints as its server exits, before the code. */
const SERVER_EXIT = "quit-check: the server exited with code ";

/** Beside `main.mjs`, which finds the preload, the icons and the server from its own folder. */
const checkedMain = join(root, "dist/quit-check.mjs");

/**
 * The built main process, saying its server's exit code, and without the two things of Electron's that hang with no
 * display, as GTK draws them: the tray icon and the window's own buttons.
 */
function writeCheckedMain(): void {
  const electron = `
    import { BrowserWindow as Window, utilityProcess as processes } from "electron";
    export * from "electron";
    export const utilityProcess = {
      fork(...args) {
        const child = processes.fork(...args);
        // Said here: the app has often quit before the server's log has its last line.
        child.once("exit", (code) => console.log("${SERVER_EXIT}" + code));
        return child;
      },
    };
    export class Tray {
      constructor() {
        return new Proxy(this, { get: () => () => {} });
      }
    }
    export const BrowserWindow = new Proxy(Window, {
      construct(target, [{ titleBarOverlay, ...options }]) {
        const window = new target(options);
        window.setTitleBarOverlay = () => {};
        return window;
      },
    });`;
  writeFileSync(join(root, "dist/quit-check-electron.mjs"), electron);
  const main = readFileSync(join(root, "dist/main.mjs"), "utf8");
  writeFileSync(checkedMain, main.replaceAll(/from ?"electron"/g, 'from "./quit-check-electron.mjs"'));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, timeoutMs: number, look: () => T | null | Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await look();
    if (found !== null) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port")),
      );
    });
  });

/** The app's environment: nothing of the user's session, so it finds no real data dir, service, tray or display. */
function environment(home: string, cortexPort: number, runnerPort: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: home,
    [brandEnv("CORTEX_HOME")]: join(home, "cortex"),
    [brandEnv("CORTEX_PORT")]: String(cortexPort),
    [brandEnv("RUNNER_HOME")]: join(home, "runner"),
    [brandEnv("RUNNER_PORT")]: String(runnerPort),
    [brandEnv("USER_HOME")]: home,
    [brandEnv("POLLERS")]: "0",
  };
}

/** Quits as the tray's Quit does, through the main process's inspector. */
async function quitApp(inspector: string): Promise<void> {
  const socket = new WebSocket(inspector);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("The app's inspector refused")), { once: true });
  });
  const expression = `process.getBuiltinModule("module").createRequire("/")("electron").app.quit()`;
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression } }));
  const reply = await new Promise<string>((resolve) => {
    socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
  });
  socket.close();
  if (reply.includes("exceptionDetails")) throw new Error(`The app wouldn't quit: ${reply}`);
}

const killGroup = (app: ChildProcess) => {
  try {
    process.kill(-app.pid!, "SIGKILL");
  } catch {
    // Already gone, as it should be.
  }
};

/** Runs the app, quits it one way, and answers what went wrong, or null. */
async function check(way: Way, holdMs: number): Promise<string | null> {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-quit-check-`));
  const [cortexPort, runnerPort] = [await freePort(), await freePort()];
  const url = `http://127.0.0.1:${cortexPort}`;
  const profile = join(home, "profile");
  mkdirSync(profile);
  // Past the first run: this computer runs its own Cortex.
  writeFileSync(join(profile, "prefs.json"), JSON.stringify({ setup: "this-computer", cortexUrl: url }));

  const electron = createRequire(import.meta.url)("electron") as string;
  const app = spawn(electron, ["--inspect=0", "--ozone-platform=headless", `--user-data-dir=${profile}`, checkedMain], {
    env: environment(home, cortexPort, runnerPort),
    // A process group of its own, as a service's processes have.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<string>((resolve) => {
    app.once("exit", (code, signal) => resolve(signal ?? `code ${code}`));
  });
  try {
    const pid = await until("the app's server", START_TIMEOUT_MS, async () => {
      if (app.exitCode !== null) throw new Error(`The app ended before its server ran:\n${output}`);
      const up = await fetch(`${url}/api/health`).then(
        (res) => res.ok,
        () => false,
      );
      return up ? (JSON.parse(readFileSync(join(home, "cortex", "server.json"), "utf8")) as { pid: number }).pid : null;
    });
    await sleep(SETTLE_MS);

    // Stopped by the system it can't answer, so the app waits; SIGTERM reaches it once it goes on.
    process.kill(pid, "SIGSTOP");
    const before = output.length;
    const from = Date.now();
    if (way === "main") process.kill(app.pid!, "SIGTERM");
    else if (way === "group") process.kill(-app.pid!, "SIGTERM");
    else await quitApp(/ws:\/\/\S+/.exec(output)![0]);
    await sleep(holdMs);
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      return `the app ended while its server was stopping (${await ended})\n${output.slice(-2000)}`;
    }
    const how = await Promise.race([ended, sleep(QUIT_TIMEOUT_MS).then(() => "a timeout")]);
    const said = output.slice(before);
    console.log(
      `${way}: ended with ${how} after ${Date.now() - from} ms, with ${said.split("\n").length - 1} lines of output`,
    );
    if (how !== "code 0") return `the app ended with ${how}\n${said.slice(-2000)}`;
    if (!said.includes(`${SERVER_EXIT}0\n`)) return `its server didn't stop with code 0\n${said.slice(-2000)}`;
    return null;
  } catch (error) {
    const log = join(profile, "logs", "server.log");
    const served = existsSync(log) ? readFileSync(log, "utf8").slice(-3000) : "nothing";
    throw new Error(`${way}: the app said:\n${output.slice(-3000)}\nand its server:\n${served}`, { cause: error });
  } finally {
    killGroup(app);
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { times: { type: "string", default: "1" }, hold: { type: "string", default: "2000" } },
});
if (process.platform !== "linux") throw new Error("The quit check runs on Linux only");
if (!existsSync(join(root, "../server/dist/server.mjs")) || !existsSync(join(root, "../web/dist/index.html"))) {
  throw new Error("Run `pnpm desktop:build` first: the app needs the built server and web app");
}
await import("./build.ts");
writeCheckedMain();

const ways = positionals.length > 0 ? WAYS.filter((way) => positionals.includes(way)) : WAYS;
for (const way of ways) {
  for (let n = 0; n < Number(values.times); n++) {
    const problem = await check(way, Number(values.hold));
    if (!problem) continue;
    console.error(`${way}: ${problem}`);
    process.exitCode = 1;
  }
}
