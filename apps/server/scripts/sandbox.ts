/**
 * `pnpm sandbox`: runs this checkout's board on its own ports so a change can be tried in the browser
 * without touching the board the user runs from main.
 *
 *   pnpm sandbox [--seed basic|review|threads|showcase|social|stats|dense|sail|crowded|branches|machine|handback|merging|none]   isolated: own server, temp data dir, seeded (default)
 *   pnpm sandbox --desktop                            also opens the Electron shell on the sandbox (isolated only)
 *   pnpm sandbox --runner                             also runs a second server in the runner role, as a remote machine would
 *   pnpm sandbox --cortex                             also runs a Cortex for this computer: `local` sign-in, with a runner inside it
 *   pnpm sandbox --cortex --stand-in                  the Cortex signs in with the stand-in instead, as in the cloud, with no runner
 *   pnpm sandbox --boards                             three more boards: one to switch to, an archived one and one that can't be opened
 *   pnpm sandbox --pollers                            leaves the background work on: Sail's engine, the review watchdog, session status
 *   pnpm sandbox --prod                               serves a production build instead of Vite's dev server (no hot reload)
 *   pnpm sandbox --live                               Vite only, on the real server's data (writes are rejected)
 *   pnpm sandbox status                               prints the running sandbox's ready line
 *   pnpm sandbox stop                                 stops it and deletes its data dir
 *
 * Prints one `SANDBOX_READY {json}` line once the board answers; agents wait for it before opening the URL.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
  DEFAULT_SERVER_PORT,
  DEFAULT_WEB_PORT,
  Health,
  brandEnv,
  desktopSandboxEnv,
  type ServerRole,
} from "@repo/contracts";

const READY_PREFIX = "SANDBOX_READY";
const isWindows = process.platform === "win32";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const serverDir = join(repoRoot, "apps", "server");
const cortexDir = join(repoRoot, "apps", "cortex");
const webDir = join(repoRoot, "apps", "web");
const desktopDir = join(repoRoot, "apps", "desktop");
// One sandbox per checkout: a second `pnpm sandbox` in the same worktree finds the first instead of racing it.
const sandboxName = basename(resolve(repoRoot)).replace(/[^\w.-]/g, "_");
const home = join(tmpdir(), `${BRAND.id}-sandbox-${sandboxName}`);
const stateFile = join(home, "sandbox.json");

interface SandboxState {
  pid: number;
  childPids: number[];
  mode: "isolated" | "live";
  seed: string | null;
  url: string;
  /** When the processes above had all started; a pid that started later was reused by something else. */
  startedAt: number;
  serverPort: number;
  webPort: number;
  home: string;
  /** Serving a production build of the web app (`--prod`) rather than Vite's dev server. */
  prod?: boolean;
  /** Started with `--boards`, so with several of them. */
  boards?: boolean;
  /** The Electron shell `--desktop` opened on this sandbox; stopping the sandbox closes it. */
  desktop?: { pid: number; startedAt: number };
  /** The second server `--runner` started in the runner role, with a data dir of its own. */
  runner?: { url: string; port: number; home: string };
  /**
   * The second server `--cortex` started in the cortex role, likewise. `signIn`: `local` (this computer is the owner,
   * with this computer's runner inside it, on `runnerPort`) or `stand-in` (`--stand-in`, a page to sign in at).
   */
  cortex?: { url: string; port: number; home: string; signIn?: "local" | "stand-in"; runnerPort?: number };
  /**
   * Where the board's own runner listens once Settings lets other machines run tasks here (hostedRunner.ts): a free
   * port, never the user's 4318.
   */
  hostedRunnerPort?: number;
}

function fail(message: string): never {
  console.error(`[sandbox] ${message}`);
  process.exit(1);
}

/** The board the user runs every day. Nothing here may write to it. */
function assertNotRealHome(dir: string): void {
  const real = process.env[brandEnv("HOME")] ?? join(homedir(), `.${BRAND.id}`);
  const norm = (p: string) => resolve(p).toLowerCase();
  if (norm(dir) === norm(real) || norm(dir) === norm(join(homedir(), `.${BRAND.id}`))) {
    fail(`refusing to use the real data dir ${dir}`);
  }
}

function readState(): SandboxState | null {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8")) as SandboxState;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killTree(pid: number): void {
  if (!isAlive(pid)) return;
  if (isWindows) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  // Children are spawned detached on POSIX, so each leads its own process group.
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

function removeHome(): void {
  assertNotRealHome(home);
  // SQLite's files stay locked for a moment after the server dies on Windows.
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

async function waitForExit(pids: number[], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pids.some(isAlive) && Date.now() < deadline) await sleep(100);
}

interface ProcessInfo {
  startedAt: number;
  commandLine: string;
}

/**
 * Start time and command line of the given live pids. Exits when the lookup itself can't run: without it there's
 * no telling this sandbox's processes from unrelated ones, so nothing may be killed or deleted.
 */
function processInfo(pids: number[]): Map<number, ProcessInfo> {
  const info = new Map<number, ProcessInfo>();
  const live = pids.filter(isAlive);
  if (live.length === 0) return info;
  if (isWindows) {
    const filter = live.map((pid) => `ProcessId=${pid}`).join(" OR ");
    const script =
      `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { '{0}|{1}|{2}' -f ` +
      "$_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.CommandLine }";
    const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
    if (out.error || out.stdout === null)
      fail(`can't list processes with powershell: ${out.error?.message ?? "no output"}`);
    for (const line of out.stdout.split(/\r?\n/)) {
      const [pid, startedAt, ...commandLine] = line.split("|");
      if (pid && startedAt) info.set(Number(pid), { startedAt: Number(startedAt), commandLine: commandLine.join("|") });
    }
    return info;
  }
  // The C locale keeps lstart in the English format Date.parse reads. ps exits 1 when a pid is gone; that's fine.
  const out = spawnSync("ps", ["-o", "pid=,lstart=,args=", "-p", live.join(",")], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  if (out.error || out.stdout === null) fail(`can't list processes with ps: ${out.error?.message ?? "no output"}`);
  for (const line of out.stdout.split("\n")) {
    // lstart is always five fields, e.g. "Thu Oct 15 17:21:35 2026".
    const [pid, ...rest] = line.trim().split(/\s+/);
    if (!pid || rest.length < 5) continue;
    info.set(Number(pid), { startedAt: Date.parse(rest.slice(0, 5).join(" ")), commandLine: rest.slice(5).join(" ") });
  }
  return info;
}

const normalizePath = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

/**
 * The state's pids that still belong to this sandbox. The state file outlives crashes and reboots, and the OS
 * reuses pids, so a pid only counts when its process started before the sandbox finished starting and its
 * command line is this checkout's.
 */
function ownedPids(state: SandboxState): number[] {
  const info = processInfo([state.pid, ...state.childPids]);
  const root = normalizePath(repoRoot);
  return [...info].flatMap(([pid, { startedAt, commandLine }]) => {
    const line = normalizePath(commandLine);
    const ours = pid === state.pid ? line.includes("scripts/sandbox.ts") : line.includes(root);
    return ours && startedAt <= state.startedAt ? [pid] : [];
  });
}

/** The shell launcher's pid while it still is the process `--desktop` started (same checks as `ownedPids`). */
function ownedDesktopPid(state: SandboxState): number | null {
  if (!state.desktop) return null;
  const { pid, startedAt } = state.desktop;
  const found = processInfo([pid]).get(pid);
  const ours = found && normalizePath(found.commandLine).includes(normalizePath(desktopDir));
  return ours && found.startedAt <= startedAt ? pid : null;
}

/** Closes the sandbox's Electron shell, if it is still open. */
async function stopDesktop(state: SandboxState): Promise<void> {
  const pid = ownedDesktopPid(state);
  if (pid === null) return;
  killTree(pid);
  await waitForExit([pid]);
}

/** Kills what's left of a sandbox (only processes it started) and deletes its home. */
async function cleanUp(state: SandboxState): Promise<void> {
  await stopDesktop(state);
  const pids = ownedPids(state);
  for (const pid of pids) killTree(pid);
  await waitForExit(pids);
  const ports = state.mode === "live" ? [state.webPort] : [state.serverPort, state.webPort];
  if (state.runner) ports.push(state.runner.port);
  if (state.cortex) ports.push(state.cortex.port);
  if (state.cortex?.runnerPort) ports.push(state.cortex.runnerPort);
  const busy = await waitForPortsClosed(ports);
  if (busy.length > 0) {
    // Something else holds them now; this sandbox didn't start it, so leave it alone.
    console.warn(`[sandbox] port ${busy.join(", ")} still in use after stopping`);
  }
  removeHome();
}

async function stop(): Promise<void> {
  const state = readState();
  if (!state) {
    if (existsSync(home)) removeHome();
    console.log("[sandbox] no sandbox running");
    return;
  }
  await cleanUp(state);
  console.log(`[sandbox] stopped; removed ${home}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isListening = (port: number) =>
  new Promise<boolean>((resolveListening) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolveListening(true);
    });
    socket.once("error", () => resolveListening(false));
  });

/** The ports still listening once the timeout passes. */
async function waitForPortsClosed(ports: number[], timeoutMs = 10_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy: number[] = [];
    for (const port of ports) if (await isListening(port)) busy.push(port);
    if (busy.length === 0 || Date.now() > deadline) return busy;
    await sleep(200);
  }
}

/** A free localhost port that isn't one of the defaults the user's own board uses. */
function freePort(taken: number[]): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        const defaults = [DEFAULT_SERVER_PORT, DEFAULT_WEB_PORT, DEFAULT_RUNNER_PORT, DEFAULT_CORTEX_PORT];
        if ([...defaults, ...taken].includes(port)) resolvePort(freePort(taken));
        else resolvePort(port);
      });
    });
  });
}

async function waitFor(url: string, check: (res: Response) => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (await check(res)) return;
    } catch {
      // Not listening yet.
    }
    await sleep(300);
  }
  throw new Error(`${what} did not answer at ${url}`);
}

const isOurs = (role: ServerRole) => async (res: Response) => {
  const health = Health.safeParse(res.ok ? await res.json() : null);
  return health.success && health.data.id === BRAND.id && health.data.role === role;
};
const isOurHealth = isOurs("board");

function run(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: !isWindows,
  });
  const prefix = (chunk: Buffer) =>
    chunk
      .toString()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => `[${name}] ${line}\n`)
      .join("");
  child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(prefix(chunk)));
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(prefix(chunk)));
  return child;
}

/**
 * Opens the Electron shell on the sandbox, unless one is already open. It runs detached from this command, so
 * `--desktop` also works on a sandbox an earlier command started; `stop` closes it again.
 */
async function openDesktop(state: SandboxState): Promise<void> {
  if (state.mode !== "isolated") {
    throw new Error("--desktop needs the isolated sandbox: the shell must never attach to the real board");
  }
  if (ownedDesktopPid(state) !== null) {
    console.log("[sandbox] the desktop shell is already open");
    return;
  }
  // With a cloud server, the shell starts knowing its address, so its board list has the Cortex group to sign in
  // to (desktop.md#boards-on-a-cortex). Only a first open: a later one keeps what was changed in the app.
  const profile = join(state.home, "desktop");
  if (state.cortex && !existsSync(join(profile, "prefs.json"))) {
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "prefs.json"), JSON.stringify({ cortexUrl: state.cortex.url }));
  }
  const logPath = join(state.home, "desktop.log");
  const log = openSync(logPath, "w");
  const child = spawn(process.execPath, [join(desktopDir, "scripts", "launch.ts")], {
    cwd: desktopDir,
    env: desktopSandboxEnv(process.env, state),
    stdio: ["ignore", log, log],
    detached: !isWindows,
    windowsHide: true,
  });
  closeSync(log);
  child.unref();
  let exitCode: number | undefined;
  child.once("exit", (code) => (exitCode = code ?? 1));
  // Recorded at once, so a `stop` during the wait below still finds the shell and closes it.
  const writeState = (desktop: SandboxState["desktop"]) =>
    writeFileSync(stateFile, JSON.stringify({ ...state, desktop } satisfies SandboxState, null, 2));
  if (child.pid) writeState({ pid: child.pid, startedAt: Date.now() });
  // A broken build or a refused sandbox ends the launcher within moments; say so rather than leave no window.
  await sleep(4000);
  if (!child.pid || exitCode !== undefined) {
    writeState(undefined);
    const tail = readFileSync(logPath, "utf8").slice(-2000);
    throw new Error(`the desktop shell exited (code ${exitCode}); log ${logPath}\n${tail}`);
  }
  console.log(`[sandbox] desktop shell open (log ${logPath}); \`pnpm sandbox stop\` closes it`);
}

function parseArgs(argv: string[], isScenarioName: (name: string) => boolean) {
  const live = argv.includes("--live");
  const desktop = argv.includes("--desktop");
  const prod = argv.includes("--prod");
  const runner = argv.includes("--runner");
  const cortex = argv.includes("--cortex");
  const standIn = argv.includes("--stand-in");
  const boards = argv.includes("--boards");
  const pollers = argv.includes("--pollers");
  const seedIndex = argv.indexOf("--seed");
  const seed = seedIndex >= 0 ? argv[seedIndex + 1] : "basic";
  const unknown = argv.find(
    (arg, i) =>
      ![
        "--live",
        "--desktop",
        "--prod",
        "--runner",
        "--cortex",
        "--stand-in",
        "--boards",
        "--pollers",
        "--seed",
      ].includes(arg) && !(seedIndex >= 0 && i === seedIndex + 1),
  );
  if (unknown !== undefined) {
    fail(
      `unknown argument "${unknown}" (stop, status, or flags: --seed <name>, --live, --desktop, --prod, --runner, --cortex, --stand-in, --boards, --pollers)`,
    );
  }
  if (live && desktop) fail("--desktop has no effect with --live: the shell must never attach to the real board");
  if (live && runner) fail("--runner needs the isolated sandbox: a runner beside the real board would share nothing");
  if (live && cortex) fail("--cortex needs the isolated sandbox: it never runs beside the real board");
  if (standIn && !cortex) fail("--stand-in is how the --cortex server signs in; add --cortex");
  if (!seed || (seed !== "none" && !isScenarioName(seed)))
    fail(
      `unknown seed "${seed}" (basic, review, threads, showcase, social, stats, dense, sail, crowded, branches, machine, handback, merging, personal, none)`,
    );
  if (live && seedIndex >= 0) fail("--seed has no effect with --live, which shows the real board");
  if (live && boards) fail("--boards has no effect with --live, which shows the real boards");
  if (live && pollers) fail("--pollers has no effect with --live: the real server runs its own");
  return { live, seed, desktop, prod, runner, cortex, standIn, boards, pollers };
}

async function start(argv: string[]): Promise<void> {
  // Loaded here so `status` and `stop` don't open SQLite (and print its experimental warning).
  const { isScenarioName, seedDatabase } = await import("../src/dev/seeds.ts");
  const { live, seed, desktop, prod, runner, cortex, standIn, boards, pollers } = parseArgs(argv, isScenarioName);
  const existing = readState();
  if (existing && ownedPids(existing).includes(existing.pid)) {
    // Same checkout: hand back the running one instead of a port clash. A dev sandbox hot-reloads its edits; a
    // production one serves the build it started with, so asking for the other kind needs a fresh one.
    if (Boolean(existing.prod) !== prod) {
      fail(
        `a ${existing.prod ? "production" : "dev"} sandbox is already running; ` +
          `run \`pnpm sandbox stop\` first for a ${prod ? "production" : "dev"} one`,
      );
    }
    if (runner && !existing.runner)
      fail("the running sandbox has no runner; run `pnpm sandbox stop` first, then --runner");
    if (cortex && !existing.cortex)
      fail("the running sandbox has no cloud server; run `pnpm sandbox stop` first, then --cortex");
    if (boards && !existing.boards)
      fail("the running sandbox has one board; run `pnpm sandbox stop` first, then --boards");
    console.log(
      `[sandbox] already running (${existing.mode}${existing.prod ? ", production build" : ""}` +
        `${existing.seed ? `, seed ${existing.seed}` : ""}${existing.runner ? ", with a runner" : ""}${existing.cortex ? ", with a cloud server" : ""}); run \`pnpm sandbox stop\` first for a fresh one`,
    );
    console.log(`${READY_PREFIX} ${JSON.stringify(existing)}`);
    if (desktop) await openDesktop(existing).catch((error: Error) => fail(error.message));
    return;
  }
  // A crashed sandbox can leave its server or Vite running; stop them before reusing the home.
  if (existing) await cleanUp(existing);
  else if (existsSync(home)) removeHome();
  mkdirSync(home, { recursive: true });

  const realServerPort = Number(process.env[brandEnv("PORT")] ?? DEFAULT_SERVER_PORT);
  const serverPort = live ? realServerPort : await freePort([]);
  const webPort = await freePort([serverPort]);
  const runnerPort = runner ? await freePort([serverPort, webPort]) : null;
  const cortexPort = cortex ? await freePort([serverPort, webPort, ...(runnerPort ? [runnerPort] : [])]) : null;
  const cortexRunnerPort =
    cortex && !standIn
      ? await freePort([serverPort, webPort, ...[runnerPort, cortexPort].filter((p) => p !== null)])
      : null;
  const others = [runnerPort, cortexPort, cortexRunnerPort].filter((port) => port !== null);
  const hostedRunnerPort = live ? null : await freePort([serverPort, webPort, ...others]);
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const url = `http://127.0.0.1:${webPort}/`;

  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit the user's own board settings: a token would lock the sandbox out, a home would share data.
  delete env[brandEnv("TOKEN")];
  delete env[brandEnv("HOME")];
  delete env[brandEnv("USER_HOME")];
  delete env[brandEnv("BOARD_HOME")];
  env[brandEnv("PORT")] = String(serverPort);
  env[brandEnv("WEB_PORT")] = String(webPort);
  if (hostedRunnerPort !== null) env[brandEnv("RUNNER_PORT")] = String(hostedRunnerPort);
  else delete env[brandEnv("RUNNER_PORT")];

  const children: ChildProcess[] = [];
  let stopping = false;
  const shutdown = (code: number) => {
    if (stopping) return;
    stopping = true;
    const current = readState();
    void (current ? stopDesktop(current) : Promise.resolve())
      .then(() => {
        for (const child of children) if (child.pid) killTree(child.pid);
        return waitForExit(children.flatMap((c) => (c.pid ? [c.pid] : [])));
      })
      .then(() => {
        removeHome();
        process.exit(code);
      });
  };
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  const viteBin = join(
    dirname(createRequire(join(webDir, "package.json")).resolve("vite/package.json")),
    "bin",
    "vite.js",
  );
  const viteConfig = join(webDir, "vite.config.ts");
  // React's development build is several times slower to render, so `--prod` judges performance on a production
  // build. It goes in the sandbox's home, leaving apps/web/dist alone; `vite preview` reuses the dev server's proxy.
  // The cloud server serves the same build itself, as it does when hosted: its guard answers one address only, so Vite
  // can't stand before it. Built before anything starts, so a failed build leaves nothing running.
  const outDir = join(home, "web-dist");
  if (prod || cortex) {
    console.log(`[sandbox] building the web app for ${prod ? "--prod" : "--cortex"}`);
    const build = spawnSync(process.execPath, [viteBin, "build", "--config", viteConfig, "--outDir", outDir], {
      cwd: webDir,
      env,
      stdio: "inherit",
    });
    if (build.status !== 0) {
      removeHome();
      fail("the production build failed");
    }
  }

  if (live) {
    try {
      await waitFor(`${serverUrl}/api/health`, isOurHealth, "the real server");
    } catch {
      removeHome();
      fail(`--live needs the real server on ${serverUrl}; start it (or the desktop app) first`);
    }
    console.warn(
      [
        "[sandbox] ================================================================",
        `[sandbox] LIVE MODE: this shows the REAL board from ${serverUrl}.`,
        `[sandbox] The real server only accepts writes from port ${DEFAULT_WEB_PORT}, so changes made here`,
        "[sandbox] are rejected (403). Use the isolated mode to try anything that writes.",
        "[sandbox] ================================================================",
      ].join("\n"),
    );
  } else {
    assertNotRealHome(home);
    const dataDir = join(home, "data");
    mkdirSync(dataDir, { recursive: true });
    if (seed !== "none" && isScenarioName(seed)) {
      seedDatabase(join(dataDir, "data.sqlite"), seed, {
        workspaceRoot: resolve(repoRoot),
        ...(runner ? { runnerDataDir: join(home, "runner", "data") } : {}),
      });
    }
    if (boards) {
      const { seedBoards } = await import("../src/dev/seedBoards.ts");
      seedBoards(dataDir);
      if (cortex) seedBoards(join(home, "cortex", "data"), { empty: true });
    }
    env[brandEnv("HOME")] = dataDir;
    // `--pollers` leaves the background work on (Sail's engine, the review watchdog, session status), for trying
    // what only they do; it all stays in the sandbox's own data dirs.
    if (!pollers) env[brandEnv("POLLERS")] = "0";
    else delete env[brandEnv("POLLERS")];
    // With the pollers off, /api/demo stands in for them so the README demo can show PR checks and Sail runs.
    env[brandEnv("DEMO")] = "1";
    // A folder that doesn't exist: no T3 Code install is detected, so nothing reaches the user's T3 threads.
    env.T3CODE_HOME = join(home, "no-t3");
    // Nor is the user's own runner looked for, which would keep the sandbox's board from hosting one.
    env[brandEnv("RUNNER_HOME")] = join(home, "no-runner");
    // A home of its own: installing or syncing skills writes `<home>/.claude/skills`, never the user's.
    env[brandEnv("USER_HOME")] = join(home, "user");
    // Vite serves the UI; a stale build in apps/web/dist would only confuse.
    env[brandEnv("WEB_DIST")] = join(home, "no-web-dist");
    // `tsx watch` rather than `node --watch`, which also restarts when a file is only read (NTFS last-access).
    const tsxBin = join(
      dirname(createRequire(join(serverDir, "package.json")).resolve("tsx/package.json")),
      "dist",
      "cli.mjs",
    );
    children.push(
      // Absolute paths put this checkout in each child's command line, which `ownedPids` checks.
      run("server", [tsxBin, "watch", "--clear-screen=false", join(serverDir, "src", "main.ts")], serverDir, env),
    );
    if (runnerPort !== null) {
      // The machine a task would run on: the same server in the runner role, sharing nothing with the board above.
      const runnerHome = join(home, "runner");
      const runnerEnv: NodeJS.ProcessEnv = {
        ...env,
        [brandEnv("PORT")]: String(runnerPort),
        [brandEnv("HOME")]: join(runnerHome, "data"),
        [brandEnv("USER_HOME")]: join(runnerHome, "user"),
        // The board on "its computer" is the sandbox's own, never the user's desktop app at `~/.<id>`: the runner
        // reports that board's boards, and the owner can change them from a cloud server.
        [brandEnv("BOARD_HOME")]: dataDir,
        [brandEnv("ROLE")]: "runner",
      };
      delete runnerEnv[brandEnv("DEMO")];
      delete runnerEnv[brandEnv("WEB_DIST")];
      children.push(
        run(
          "runner",
          [tsxBin, "watch", "--clear-screen=false", join(serverDir, "src", "main.ts"), "--runner"],
          serverDir,
          runnerEnv,
        ),
      );
    }
    if (cortexPort !== null) {
      // The server as it runs in the cloud, started through its own package; it sets the role itself.
      const cortexHome = join(home, "cortex");
      const cortexEnv: NodeJS.ProcessEnv = {
        ...env,
        [brandEnv("PORT")]: String(cortexPort),
        [brandEnv("HOME")]: join(cortexHome, "data"),
        // Its old board server's folder is the sandbox board's, never the user's real one.
        [brandEnv("BOARD_HOME")]: dataDir,
        [brandEnv("WEB_DIST")]: outDir,
        ...(standIn
          ? {
              // A page with a button for the owner, in place of WorkOS. Its cookies outlive a reload of the server.
              [brandEnv("SIGN_IN")]: "stand-in",
              [brandEnv("COOKIE_SECRET")]: randomBytes(32).toString("base64url"),
              [brandEnv("LOCAL_RUNNER")]: "off",
            }
          : {
              // A Cortex for this computer (ADR 0041): whoever is here is the owner, and this computer's runner runs
              // inside it, in the sandbox's folders: its data, its port and a home of its own for skills.
              [brandEnv("SIGN_IN")]: "local",
              [brandEnv("LOCAL_RUNNER")]: "on",
              [brandEnv("RUNNER_HOME")]: join(cortexHome, "runner"),
              [brandEnv("RUNNER_PORT")]: String(cortexRunnerPort),
              [brandEnv("USER_HOME")]: join(cortexHome, "user"),
            }),
      };
      const unset = ["DEMO", "WEB_PORT", "BIND", "PROXY", ...(standIn ? ["USER_HOME", "RUNNER_PORT"] : [])];
      for (const name of unset) delete cortexEnv[brandEnv(name)];
      children.push(
        run(
          "cortex",
          [tsxBin, "watch", "--clear-screen=false", join(cortexDir, "src", "main.ts")],
          cortexDir,
          cortexEnv,
        ),
      );
    }
  }

  if (prod) {
    const args = ["preview", "--config", viteConfig, "--outDir", outDir, "--port", String(webPort), "--strictPort"];
    children.push(run("web", [viteBin, ...args], webDir, env));
  } else {
    children.push(run("web", [viteBin, "--config", viteConfig], webDir, env));
  }

  for (const child of children) {
    child.once("exit", (code) => {
      if (stopping) return;
      console.error(`[sandbox] a child process exited (code ${code}); stopping`);
      shutdown(1);
    });
  }

  const state: SandboxState = {
    pid: process.pid,
    childPids: children.flatMap((c) => (c.pid ? [c.pid] : [])),
    mode: live ? "live" : "isolated",
    startedAt: Date.now(),
    seed: live ? null : seed,
    ...(prod ? { prod } : {}),
    ...(boards ? { boards } : {}),
    ...(runnerPort !== null
      ? { runner: { url: `http://127.0.0.1:${runnerPort}`, port: runnerPort, home: join(home, "runner") } }
      : {}),
    ...(cortexPort !== null
      ? {
          cortex: {
            url: `http://127.0.0.1:${cortexPort}`,
            port: cortexPort,
            home: join(home, "cortex"),
            signIn: standIn ? ("stand-in" as const) : ("local" as const),
            ...(cortexRunnerPort !== null ? { runnerPort: cortexRunnerPort } : {}),
          },
        }
      : {}),
    ...(hostedRunnerPort !== null ? { hostedRunnerPort } : {}),
    url,
    serverPort,
    webPort,
    home,
  };
  writeFileSync(stateFile, JSON.stringify(state, null, 2));

  try {
    if (!live) await waitFor(`${serverUrl}/api/health`, isOurHealth, "the sandbox server");
    if (state.runner) await waitFor(`${state.runner.url}/api/health`, isOurs("runner"), "the sandbox runner");
    if (state.cortex) await waitFor(`${state.cortex.url}/api/health`, isOurs("cortex"), "the sandbox cloud server");
    await waitFor(url, async (res) => res.ok, "Vite");
    // Through Vite's proxy too, so the ready line means the board can actually load its data.
    await waitFor(`http://127.0.0.1:${webPort}/api/health`, isOurHealth, "Vite's proxy");
  } catch (error) {
    console.error(`[sandbox] ${(error as Error).message}`);
    shutdown(1);
    return;
  }
  // The Stats page's Plan limits, which would otherwise read the developer's own CLI logins.
  if (!live && (seed === "showcase" || seed === "stats")) {
    const { demoProviderLimits } = await import("../src/dev/providerLimitsDemo.ts");
    await fetch(`${serverUrl}/api/demo/provider-limits`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: url.replace(/\/$/, "") },
      body: JSON.stringify({ providers: demoProviderLimits(Date.now()) }),
    }).catch((error: Error) => console.error(`[sandbox] couldn't seed plan limits: ${error.message}`));
  }
  console.log(`${READY_PREFIX} ${JSON.stringify(state)}`);
  console.log(`[sandbox] open ${url}  ·  stop with \`pnpm sandbox stop\` (or Ctrl+C)`);
  if (state.runner) console.log(`[sandbox] runner at ${state.runner.url} (data in ${state.runner.home})`);
  if (state.cortex) {
    const how =
      state.cortex.signIn === "stand-in"
        ? "to sign in"
        : `: this computer is the owner, and its runner is a machine there (port ${state.cortex.runnerPort})`;
    console.log(`[sandbox] Cortex: open ${state.cortex.url} ${how} (data in ${state.cortex.home})`);
  }
  // The board itself is fine without the shell, so a failed launch is reported but doesn't stop it.
  if (desktop) await openDesktop(state).catch((error: Error) => console.error(`[sandbox] ${error.message}`));
}

// pnpm forwards a literal "--" when the caller used one to separate its own flags.
const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== "--");
if (command === "stop") await stop();
else if (command === "status") {
  const state = readState();
  if (state && ownedPids(state).includes(state.pid)) console.log(`${READY_PREFIX} ${JSON.stringify(state)}`);
  else console.log("[sandbox] no sandbox running");
} else if (command === undefined || command.startsWith("--"))
  await start(command === undefined ? [] : [command, ...rest]);
else
  fail(
    `unknown command "${command}" (stop, status, or flags: --seed <name>, --live, --desktop, --prod, --runner, --cortex, --stand-in, --boards, --pollers)`,
  );
