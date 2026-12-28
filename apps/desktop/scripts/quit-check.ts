/**
 * Checks that the app quits with code 0, after the server it runs has, however it is told to: SIGTERM to its main
 * process, SIGTERM to its whole process group (what `systemctl stop` does, which takes Chromium's GPU process with it),
 * and an ordinary quit. It is the real app with a Cortex of its own, on a throwaway home and free ports, with no display.
 * That leaves out the tray icon and window buttons (writeHeadlessMain). Linux only. Needs `pnpm desktop:build` first, for
 * the server and the web app; the shell itself is built again here.
 *
 *   pnpm --filter @repo/desktop quit-check [main|group|quit …] [--times <n>] [--hold <ms>]
 *
 * `--hold` is how long the server is kept from stopping (2000), so the app waits for it as it does for a busy one.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BRAND } from "@repo/contracts";
import {
  SERVER_EXIT,
  environment,
  freePort,
  headlessMain,
  killGroup,
  sleep,
  until,
  writeHeadlessMain,
} from "./headlessApp.ts";

const WAYS = ["main", "group", "quit"] as const;
type Way = (typeof WAYS)[number];

const root = fileURLToPath(new URL("../", import.meta.url));
const START_TIMEOUT_MS = 60_000;
const QUIT_TIMEOUT_MS = 30_000;
/** For the window to have loaded the board, so its processes are all up. */
const SETTLE_MS = 2000;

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
  const app = spawn(
    electron,
    ["--inspect=0", "--ozone-platform=headless", `--user-data-dir=${profile}`, headlessMain],
    {
      env: environment(home, cortexPort, runnerPort),
      // A process group of its own, as a service's processes have.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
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
writeHeadlessMain();

const ways = positionals.length > 0 ? WAYS.filter((way) => positionals.includes(way)) : WAYS;
for (const way of ways) {
  for (let n = 0; n < Number(values.times); n++) {
    const problem = await check(way, Number(values.hold));
    if (!problem) continue;
    console.error(`${way}: ${problem}`);
    process.exitCode = 1;
  }
}
