/**
 * Times how long the app takes to show the board of a Cortex elsewhere, from the line it writes to `start.log`. It is the
 * real app, with no display, on a throwaway home; a Cortex of its own with the sandbox's large board; and a proxy between
 * them that can slow the connection down. Linux only. Needs `pnpm desktop:build` first, for the server and the web app;
 * the shell itself is built again here. Takes about a minute.
 *
 *   pnpm --filter @repo/desktop start-timing [--times <n>]
 *
 * A first start has nothing in the browser's cache, as after an update of the app; a second one does. Each is made
 * `--times` times (3) on each connection, and the median of every stage printed.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BRAND, brandEnv } from "@repo/contracts";
import { environment, freePort, headlessMain, killGroup, until, writeHeadlessMain } from "./headlessApp.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const serverRoot = join(root, "../server");
const START_TIMEOUT_MS = 60_000;

/** `delayMs` is each way, and a new connection costs one more round trip, as TCP's does. TLS isn't counted. */
interface Connection {
  name: string;
  delayMs: number;
  bytesPerMs: number;
}
const CONNECTIONS: Connection[] = [
  { name: "this computer", delayMs: 0, bytesPerMs: Infinity },
  { name: "10 Mbit/s, 40 ms each way", delayMs: 40, bytesPerMs: 1250 },
];

/** Passes connections on to `target`, as slow as `current()` says. What goes one way shares that way's speed. */
async function slowProxy(target: number, port: number, current: () => Connection): Promise<() => void> {
  const freeAt = { up: 0, down: 0 };
  const pass = (from: Socket, to: Socket, way: "up" | "down") => {
    const { delayMs, bytesPerMs } = current();
    from.on("data", (chunk) => {
      if (delayMs === 0) return void to.write(chunk);
      freeAt[way] = Math.max(performance.now(), freeAt[way]) + chunk.length / bytesPerMs;
      setTimeout(() => to.writable && to.write(chunk), freeAt[way] - performance.now() + delayMs);
    });
    from.on("close", () => setTimeout(() => to.destroy(), Math.max(0, freeAt[way] - performance.now()) + 2 * delayMs));
    from.on("error", () => from.destroy());
  };
  const server = createServer((client) => {
    client.pause();
    setTimeout(() => {
      const upstream = connect(target, "127.0.0.1");
      pass(client, upstream, "up");
      pass(upstream, client, "down");
      client.resume();
    }, 2 * current().delayMs);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return () => server.close();
}

/** Stops it as the system does, so the browser's cache is written for the next start. */
async function stop(child: ChildProcess): Promise<void> {
  const ended = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  killGroup(child);
}

/** One start of the app: its stages and their times, from its log. */
async function start(profile: string, env: NodeJS.ProcessEnv): Promise<Map<string, number>> {
  const log = join(profile, "logs", "start.log");
  rmSync(log, { force: true });
  const electron = createRequire(import.meta.url)("electron") as string;
  const app = spawn(electron, ["--ozone-platform=headless", `--user-data-dir=${profile}`, headlessMain], {
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  try {
    const line = await until("the app's start.log", START_TIMEOUT_MS, () => {
      if (existsSync(log)) return readFileSync(log, "utf8").trim();
      if (app.exitCode !== null) throw new Error(`The app ended with code ${app.exitCode} before it showed the board`);
      return null;
    });
    const stages = [...line.matchAll(/(?:start: |, )([^,]+?) (\d+) ms/g)];
    if (!line.includes("first cards")) throw new Error(`The board didn't show: ${line}`);
    return new Map(stages.map(([, stage, ms]) => [stage!, Number(ms)]));
  } catch (error) {
    throw new Error(`The app said:\n${output.slice(-3000)}`, { cause: error });
  } finally {
    await stop(app);
  }
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

const { values } = parseArgs({ options: { times: { type: "string", default: "3" } } });
if (process.platform !== "linux") throw new Error("The start timing runs on Linux only");
if (!existsSync(join(serverRoot, "dist/server.mjs")) || !existsSync(join(root, "../web/dist/index.html"))) {
  throw new Error("Run `pnpm desktop:build` first: this needs the built server and web app");
}
await import("./build.ts");
writeHeadlessMain();

const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-start-timing-`));
let connection = CONNECTIONS[0]!;
let cortex: ChildProcess | null = null;
let closeProxy = () => {};
try {
  const [cortexPort, proxyPort] = [await freePort(), await freePort()];
  const data = join(home, "cortex");
  mkdirSync(data);
  const tsx = join(
    dirname(createRequire(join(serverRoot, "package.json")).resolve("tsx/package.json")),
    "dist/cli.mjs",
  );
  const seed = `import(${JSON.stringify(join(serverRoot, "src/dev/seeds.ts"))}).then((s) => s.seedDatabase(${JSON.stringify(join(data, "data.sqlite"))}, "large"))`;
  const seeded = spawnSync(process.execPath, [tsx, "--eval", seed], { cwd: serverRoot, stdio: "inherit" });
  if (seeded.status !== 0) throw new Error("The board couldn't be seeded");

  // The proxy's port is the one Vite has in development, whose Host and Origin a Cortex on this computer takes too.
  cortex = spawn(process.execPath, [join(serverRoot, "dist/server.mjs")], {
    env: {
      ...environment(home, cortexPort, await freePort()),
      [brandEnv("HOME")]: data,
      [brandEnv("PORT")]: String(cortexPort),
      [brandEnv("WEB_PORT")]: String(proxyPort),
      [brandEnv("SIGN_IN")]: "local",
      [brandEnv("LOCAL_RUNNER")]: "off",
      [brandEnv("BOARD_HOME")]: join(home, "no-old-board"),
    },
    detached: true,
    stdio: ["ignore", "ignore", "inherit"],
  });
  await until("the Cortex", START_TIMEOUT_MS, () =>
    fetch(`http://127.0.0.1:${cortexPort}/api/health`).then(
      (res) => (res.ok ? true : null),
      () => null,
    ),
  );
  closeProxy = await slowProxy(cortexPort, proxyPort, () => connection);

  const rows = new Map<string, Map<string, number>[]>();
  for (const each of CONNECTIONS) {
    connection = each;
    for (let n = 0; n < Number(values.times); n++) {
      const profile = mkdtempSync(join(home, "profile-"));
      const prefs = { setup: "elsewhere", cortexUrl: `http://127.0.0.1:${proxyPort}` };
      writeFileSync(join(profile, "prefs.json"), JSON.stringify(prefs));
      // Ports nothing answers on for a Cortex here, and a runner of its own.
      const env = environment(join(profile, "home"), await freePort(), await freePort());
      for (const which of ["first", "second"]) {
        const row = `${each.name}, ${which} start`;
        rows.set(row, [...(rows.get(row) ?? []), await start(profile, env)]);
      }
    }
  }
  console.table(
    Object.fromEntries(
      [...rows].map(([row, starts]) => [
        row,
        Object.fromEntries(
          [...starts[0]!.keys()].map((stage) => [stage, median(starts.map((s) => s.get(stage) ?? Number.NaN))]),
        ),
      ]),
    ),
  );
} finally {
  if (cortex) await stop(cortex);
  closeProxy();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
