/**
 * `pnpm sandbox`: runs this checkout's server, as this computer's Cortex, on its own ports so a change can be tried in
 * the browser without touching the Cortex the user runs from main.
 *
 *   pnpm sandbox [--seed <scenario>|none]   this computer's Cortex: `local` sign-in, its runner inside it, a temp data
 *                                           dir, seeded (basic unless named), Vite with hot reload in front (default)
 *   pnpm sandbox --stand-in                 the Cortex signs in with the stand-in instead, as in the cloud, with no
 *                                           runner; it serves a build of the web app itself
 *   pnpm sandbox --runner                   also runs a second runner, joined to the Cortex with a code, as a remote
 *                                           machine would
 *   pnpm sandbox --machines <n>             also runs n runners with nothing on them, joined one after another, to see what
 *                                           many machines cost (`--numbered` keeps the names they join with, "engine 2")
 *   pnpm sandbox --desktop                  also opens the Electron shell on the sandbox
 *   pnpm sandbox --boards                   three more boards: one to switch to, an archived one and one that can't be opened
 *   pnpm sandbox --pollers                  leaves the background work on: Sail's engine, the review watchdog, session status
 *   pnpm sandbox --inspect                  opens the Cortex's inspector on a free port, for `pnpm sandbox:measure` and DevTools
 *   pnpm sandbox --prod                     serves a production build instead of Vite's dev server (no hot reload)
 *   pnpm sandbox --bundle                   runs the server's bundle, as the published builds do, not its source
 *   pnpm sandbox --live                     Vite only, on the user's real Cortex (writes are refused)
 *   pnpm sandbox status                     prints the running sandbox's ready line
 *   pnpm sandbox stop                       stops it and deletes its data dir
 *
 * Prints one `SANDBOX_READY {json}` line once the board answers; agents wait for it before opening the URL.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  CONNECTION_PATH,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
  DEFAULT_SERVER_PORT,
  DEFAULT_WEB_PORT,
  FleetResponse,
  Health,
  JOIN_CODES_PATH,
  NewJoinCode,
  OutwardStatus,
  SERVER_NODE_FLAGS,
  brandEnv,
  desktopSandboxEnv,
  type ServerRole,
} from "@repo/contracts";

const READY_PREFIX = "SANDBOX_READY";
const isWindows = process.platform === "win32";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const serverDir = join(repoRoot, "apps", "server");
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
  /** The Cortex's: the sandbox's own, or with `--live` the user's. */
  serverPort: number;
  /** Vite's; null with `--stand-in`, where the Cortex serves the web app itself. */
  webPort: number | null;
  home: string;
  /**
   * How the sandbox's Cortex signs in: `local` (whoever is on this computer is the owner, with no credential) or
   * `stand-in` (`--stand-in`, a page to sign in at). None with `--live`.
   */
  signIn?: "local" | "stand-in";
  /** This computer's runner, inside the Cortex with `local` sign-in: its port and data dir. */
  localRunner?: { port: number; home: string };
  /** Serving a production build of the web app (`--prod`) rather than Vite's dev server. */
  prod?: boolean;
  /** Running the server's bundle (`--bundle`) rather than its source. */
  bundle?: boolean;
  /** Started with `--boards`, so with several of them. */
  boards?: boolean;
  /** The port of the Cortex's inspector, with `--inspect` (scripts/measure.ts). */
  inspectPort?: number;
  /** The Electron shell `--desktop` opened on this sandbox; stopping the sandbox closes it. */
  desktop?: { pid: number; startedAt: number };
  /** The second runner `--runner` started and joined to the Cortex, with a data dir of its own. */
  runner?: { url: string; port: number; home: string };
  /** The runners `--machines` started, for `sandbox:measure` to stop and go on with all at once. */
  machines?: { pid: number; port: number }[];
}

function fail(message: string): never {
  console.error(`[sandbox] ${message}`);
  process.exit(1);
}

/**
 * The data dirs of the Cortex and runner the user runs every day, and an older install's board's. Nothing here may
 * write to them.
 */
function assertNotRealHome(dir: string): void {
  const own = (suffix: string) => join(homedir(), `.${BRAND.id}${suffix}`);
  const set = ["HOME", "CORTEX_HOME", "RUNNER_HOME"].flatMap((name) => process.env[brandEnv(name)] || []);
  const norm = (p: string) => resolve(p).toLowerCase();
  if ([...set, own(""), own("-cortex"), own("-runner")].some((real) => norm(dir) === norm(real))) {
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
  const ports = [
    ...(state.mode === "live" ? [] : [state.serverPort]),
    ...(state.webPort === null ? [] : [state.webPort]),
    ...(state.localRunner ? [state.localRunner.port] : []),
    ...(state.runner ? [state.runner.port] : []),
    ...(state.machines ?? []).map((machine) => machine.port),
  ];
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

/** A free localhost port that isn't a default of this computer's own servers, an older install's board's included. */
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

async function waitFor(
  url: string,
  check: (res: Response) => Promise<boolean>,
  what: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(2000) });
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
const isOurHealth = isOurs("cortex");

/** A runner's connection to the sandbox's Cortex is up. */
const isConnected = async (res: Response) =>
  OutwardStatus.safeParse(res.ok ? await res.json() : null).data?.state === "connected";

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
    throw new Error("--desktop needs the isolated sandbox: the shell must never attach to the real Cortex");
  }
  // The shell attaches to this computer's Cortex and takes the runner inside it for its own.
  const { webPort, localRunner } = state;
  if (webPort === null || !localRunner) throw new Error("--desktop needs the sandbox's Cortex with `local` sign-in");
  if (ownedDesktopPid(state) !== null) {
    console.log("[sandbox] the desktop shell is already open");
    return;
  }
  const logPath = join(state.home, "desktop.log");
  const log = openSync(logPath, "w");
  const child = spawn(process.execPath, [join(desktopDir, "scripts", "launch.ts")], {
    cwd: desktopDir,
    env: desktopSandboxEnv(process.env, {
      home: state.home,
      serverPort: state.serverPort,
      webPort,
      runner: localRunner,
    }),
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

const FLAGS = [
  "--live",
  "--desktop",
  "--prod",
  "--runner",
  "--stand-in",
  "--boards",
  "--pollers",
  "--inspect",
  "--bundle",
  "--numbered",
  "--machines",
  "--seed",
];
const USAGE = `stop, status, or flags: ${FLAGS.join(", ")} <name>`;
/** The most `--machines` starts: each takes about 100 MB. */
const MAX_MACHINES = 200;

/**
 * PATH without the folders that have an agent's CLI, so that none of many runners asks one what it can do. `bin` gets a
 * link to git, which is often in a folder with one of them.
 */
function pathWithoutAgents(path: string, bin: string): string {
  const names = ["claude", "codex", "agy", "copilot"].flatMap((name) =>
    isWindows ? [`${name}.exe`, `${name}.cmd`] : [name],
  );
  const folders = path.split(delimiter).filter(Boolean);
  const git = isWindows ? undefined : folders.map((folder) => join(folder, "git")).find((file) => existsSync(file));
  if (git) {
    mkdirSync(bin, { recursive: true });
    symlinkSync(git, join(bin, "git"));
  }
  const without = folders.filter((folder) => !names.some((name) => existsSync(join(folder, name))));
  return [...(git ? [bin] : []), ...without].join(delimiter);
}

function parseArgs(argv: string[], scenarios: readonly string[]) {
  const live = argv.includes("--live");
  const desktop = argv.includes("--desktop");
  const prod = argv.includes("--prod");
  const runner = argv.includes("--runner");
  const standIn = argv.includes("--stand-in");
  const boards = argv.includes("--boards");
  const pollers = argv.includes("--pollers");
  const inspect = argv.includes("--inspect");
  const numbered = argv.includes("--numbered");
  const machinesIndex = argv.indexOf("--machines");
  const machines = machinesIndex >= 0 ? Number(argv[machinesIndex + 1]) : 0;
  // Many servers from source would each keep a compiler and a file watcher.
  const bundle = argv.includes("--bundle") || machinesIndex >= 0;
  const seedIndex = argv.indexOf("--seed");
  const seed = seedIndex >= 0 ? argv[seedIndex + 1] : "basic";
  if (argv.includes("--cortex")) {
    fail(
      "--cortex is gone: the sandbox's server is this computer's Cortex now, with `local` sign-in and its runner " +
        "inside it. Leave it out, or add --stand-in to sign in as in the cloud.",
    );
  }
  const valueAt = new Set([seedIndex, machinesIndex].flatMap((i) => (i >= 0 ? [i + 1] : [])));
  const unknown = argv.find((arg, i) => !FLAGS.includes(arg) && !valueAt.has(i));
  if (unknown !== undefined) fail(`unknown argument "${unknown}" (${USAGE})`);
  if (live && desktop) fail("--desktop has no effect with --live: the shell must never attach to the real Cortex");
  if (live && runner) fail("--runner needs the isolated sandbox: it never joins the real Cortex");
  if (machinesIndex >= 0 && !(Number.isInteger(machines) && machines > 0 && machines <= MAX_MACHINES)) {
    fail(`--machines takes how many, up to ${MAX_MACHINES}`);
  }
  if (numbered && machinesIndex < 0) fail("--numbered is about the names of --machines; add that too");
  if (machinesIndex >= 0 && (live || standIn)) {
    fail("--machines joins runners to the sandbox's own Cortex as its owner; leave out --live and --stand-in");
  }
  if (live && standIn) fail("--stand-in has no effect with --live, which shows the real Cortex as it signs in");
  if (standIn && runner) {
    fail(
      "--runner joins the Cortex with a code only its owner makes, which --stand-in has to sign in for; leave one out",
    );
  }
  if (standIn && desktop)
    fail("--desktop attaches to this computer's Cortex, which signs in with `local`; leave out --stand-in");
  if (!seed || (seed !== "none" && !scenarios.includes(seed))) {
    fail(`unknown seed "${seed}" (${[...scenarios, "none"].join(", ")})`);
  }
  if (live && seedIndex >= 0) fail("--seed has no effect with --live, which shows the real Cortex");
  if (live && boards) fail("--boards has no effect with --live, which shows the real boards");
  if (live && inspect) fail("--inspect has no effect with --live: the real server is never measured");
  if (live && pollers) fail("--pollers has no effect with --live: the real server runs its own");
  if (live && bundle) fail("--bundle has no effect with --live, which starts no server");
  return { live, seed, desktop, prod, runner, standIn, boards, pollers, inspect, bundle, machines, numbered };
}

/**
 * Renames the machine that just joined by this computer's name with a number after it, which the Cortex takes for a new
 * install of the same machine. Machines elsewhere have names of their own.
 */
async function giveOwnName(serverUrl: string, name: string): Promise<void> {
  const { machines } = FleetResponse.parse(await (await fetch(`${serverUrl}/api/fleet`)).json());
  const machine = machines.findLast((m) => / \d+$/.test(m.name));
  if (!machine) return;
  const res = await fetch(`${serverUrl}/api/fleet/${machine.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: serverUrl },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error(`couldn't rename ${machine.name} (${res.status}: ${await res.text()})`);
}

/** Runs a command of this checkout's server to its end, with its output prefixed like the children's. */
function runToEnd(name: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolveCode) => {
    const child = run(name, args, serverDir, env);
    child.once("exit", (code) => resolveCode(code ?? 1));
  });
}

async function start(argv: string[]): Promise<void> {
  // Loaded here so `status` and `stop` don't open SQLite (and print its experimental warning).
  const { SCENARIOS, isScenarioName, seedDatabase } = await import("../src/dev/seeds.ts");
  const { live, seed, desktop, prod, runner, standIn, boards, pollers, inspect, bundle, machines, numbered } =
    parseArgs(argv, Object.keys(SCENARIOS));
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
      fail("the running sandbox has no second runner; run `pnpm sandbox stop` first, then --runner");
    if (standIn !== (existing.signIn === "stand-in")) {
      fail(
        `the running sandbox signs in ${existing.signIn === "stand-in" ? "with the stand-in" : "as this computer"}; ` +
          "run `pnpm sandbox stop` first for the other",
      );
    }
    if (boards && !existing.boards)
      fail("the running sandbox has one board; run `pnpm sandbox stop` first, then --boards");
    if (bundle !== Boolean(existing.bundle))
      fail(
        `the running sandbox runs the server's ${existing.bundle ? "bundle" : "source"}; stop it first for the other`,
      );
    if (machines !== (existing.machines?.length ?? 0) && machines > 0)
      fail(
        `the running sandbox has ${existing.machines?.length ?? 0} runners of --machines; stop it first for ${machines}`,
      );
    if (inspect && !existing.inspectPort)
      fail("the running sandbox has no inspector; run `pnpm sandbox stop` first, then --inspect");
    console.log(
      `[sandbox] already running (${existing.mode}${existing.prod ? ", production build" : ""}` +
        `${existing.seed ? `, seed ${existing.seed}` : ""}${existing.signIn === "stand-in" ? ", stand-in sign-in" : ""}` +
        `${existing.runner ? ", with a second runner" : ""}); run \`pnpm sandbox stop\` first for a fresh one`,
    );
    console.log(`${READY_PREFIX} ${JSON.stringify(existing)}`);
    if (desktop) await openDesktop(existing).catch((error: Error) => fail(error.message));
    return;
  }
  // A crashed sandbox can leave its server or Vite running; stop them before reusing the home.
  if (existing) await cleanUp(existing);
  else if (existsSync(home)) removeHome();
  mkdirSync(home, { recursive: true });

  const realCortexPort = Number(process.env[brandEnv("CORTEX_PORT")] || DEFAULT_CORTEX_PORT);
  const taken: number[] = [];
  const nextPort = async () => {
    const port = await freePort(taken);
    taken.push(port);
    return port;
  };
  const serverPort = live ? realCortexPort : await nextPort();
  // With the stand-in the Cortex serves the web app itself: its guard answers its own address only, as in the cloud.
  const webPort = standIn ? null : await nextPort();
  const localRunnerPort = live || standIn ? null : await nextPort();
  const runnerPort = runner ? await nextPort() : null;
  const inspectPort = inspect ? await nextPort() : null;
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const url = `http://127.0.0.1:${webPort ?? serverPort}/`;
  const localRunnerHome = join(home, "local-runner");
  const runnerHome = join(home, "runner");

  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit the user's own server settings: a token or a sign-in would lock the sandbox out, a home would share
  // data, a port would reach the real Cortex or runner.
  for (const name of [
    "TOKEN",
    "HOME",
    "USER_HOME",
    "BOARD_HOME",
    "ROLE",
    "CORTEX_HOME",
    "CORTEX_PORT",
    "CORTEX_BIND",
    "RUNNER_HOME",
    "RUNNER_PORT",
    "LOCAL_RUNNER",
    "BIND",
    "PROXY",
    "PUBLIC_URL",
    "SIGN_IN",
    "COOKIE_SECRET",
    "SANDBOX_LIVE",
    "RUN_BY",
  ]) {
    delete env[brandEnv(name)];
  }
  env[brandEnv("PORT")] = String(serverPort);
  if (webPort !== null) env[brandEnv("WEB_PORT")] = String(webPort);
  // Vite in front of the real Cortex sends it its own Host, so the page reads; its Origin still keeps it from writing.
  if (live) env[brandEnv("SANDBOX_LIVE")] = "1";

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
  // With the stand-in the Cortex serves the same build itself, as it does when hosted. Built before anything starts, so
  // a failed build leaves nothing running.
  const outDir = join(home, "web-dist");
  if (prod || standIn) {
    console.log(`[sandbox] building the web app for ${standIn ? "--stand-in" : "--prod"}`);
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

  // `tsx watch` rather than `node --watch`, which also restarts when a file is only read (NTFS last-access).
  const tsxBin = join(
    dirname(createRequire(join(serverDir, "package.json")).resolve("tsx/package.json")),
    "dist",
    "cli.mjs",
  );
  // Absolute paths put this checkout in each child's command line, which `ownedPids` checks.
  const serverMain = bundle ? join(serverDir, "dist", "server.mjs") : join(serverDir, "src", "main.ts");
  const watching = bundle ? SERVER_NODE_FLAGS : [tsxBin, "watch", "--clear-screen=false"];
  if (bundle) {
    const { bundleServer } = await import("./bundleServer.ts");
    await bundleServer({ server: join(serverDir, "src", "main.ts") }, dirname(serverMain));
  }
  let runnerEnv: NodeJS.ProcessEnv | null = null;
  const many: { env: NodeJS.ProcessEnv; port: number; pid: number }[] = [];

  if (live) {
    try {
      await waitFor(`${serverUrl}/api/health`, isOurHealth, "the real Cortex");
    } catch {
      removeHome();
      fail(`--live needs the real Cortex on ${serverUrl}; start it (or the desktop app) first`);
    }
    console.warn(
      [
        "[sandbox] ================================================================",
        `[sandbox] LIVE MODE: this shows the REAL Cortex from ${serverUrl}.`,
        "[sandbox] It takes writes only from its own pages, so changes made here are",
        "[sandbox] refused (403). Use the isolated mode to try anything that writes.",
        "[sandbox] ================================================================",
      ].join("\n"),
    );
  } else {
    assertNotRealHome(home);
    const dataDir = join(home, "data");
    mkdirSync(dataDir, { recursive: true });
    // A project that shows a folder has this checkout on this computer's runner, where its tasks run too.
    const here = standIn ? {} : { thisComputer: { homeDir: localRunnerHome, folder: resolve(repoRoot) } };
    if (seed !== "none" && isScenarioName(seed)) {
      seedDatabase(join(dataDir, "data.sqlite"), seed, {
        ...here,
        ...(runner ? { runnerDataDir: join(runnerHome, "data") } : {}),
      });
    }
    if (boards) {
      const { seedBoards } = await import("../src/dev/seedBoards.ts");
      seedBoards(dataDir, { ...here, large: seed === "large" });
    }
    // `--pollers` leaves the background work on (Sail's engine, the review watchdog, session status), for trying
    // what only they do; it all stays in the sandbox's own data dirs.
    if (!pollers) env[brandEnv("POLLERS")] = "0";
    else delete env[brandEnv("POLLERS")];
    // A folder that doesn't exist: no T3 Code install is detected, so nothing reaches the user's T3 threads.
    env.T3CODE_HOME = join(home, "no-t3");
    // The runners' home for agents: their CLIs are started in it, which fails where it doesn't exist.
    if (!standIn) mkdirSync(join(home, "user"), { recursive: true });
    if (runnerPort !== null) mkdirSync(join(runnerHome, "user"), { recursive: true });
    const cortexEnv: NodeJS.ProcessEnv = {
      ...env,
      [brandEnv("HOME")]: dataDir,
      // /api/demo stands in for what machines and the providers' CLIs report, so each state can be shown.
      [brandEnv("DEMO")]: "1",
      // The old board server's data dir it would bring boards in from: none, never the user's own.
      [brandEnv("BOARD_HOME")]: join(home, "no-old-board"),
      ...(standIn
        ? {
            // A page with a button for the owner, in place of WorkOS. Its cookies outlive a reload of the server.
            [brandEnv("SIGN_IN")]: "stand-in",
            [brandEnv("COOKIE_SECRET")]: randomBytes(32).toString("base64url"),
            [brandEnv("LOCAL_RUNNER")]: "off",
            [brandEnv("WEB_DIST")]: outDir,
          }
        : {
            // A Cortex for this computer (ADR 0041): whoever is here is the owner, and this computer's runner runs
            // inside it, in the sandbox's folders: its data, its port and a home of its own for skills.
            [brandEnv("SIGN_IN")]: "local",
            [brandEnv("LOCAL_RUNNER")]: "on",
            [brandEnv("RUNNER_HOME")]: localRunnerHome,
            [brandEnv("RUNNER_PORT")]: String(localRunnerPort),
            [brandEnv("USER_HOME")]: join(home, "user"),
            // Vite serves the UI; a stale build in apps/web/dist would only confuse.
            [brandEnv("WEB_DIST")]: join(home, "no-web-dist"),
          }),
    };
    const inspectArgs = inspectPort === null ? [] : [`--inspect=127.0.0.1:${inspectPort}`];
    children.push(run("server", [...watching, ...inspectArgs, serverMain], serverDir, cortexEnv));
    if (runnerPort !== null) {
      // A machine of the Cortex's, as a remote one would be: the runner role, sharing nothing with the Cortex above.
      runnerEnv = {
        ...env,
        [brandEnv("PORT")]: String(runnerPort),
        [brandEnv("HOME")]: join(runnerHome, "data"),
        [brandEnv("USER_HOME")]: join(runnerHome, "user"),
        // Its /api/demo too, for the plan limits it answers.
        [brandEnv("DEMO")]: "1",
      };
      delete runnerEnv[brandEnv("WEB_PORT")];
      children.push(run("runner", [...watching, serverMain, "--runner"], serverDir, runnerEnv));
    }
    const machinesPath = machines > 0 ? pathWithoutAgents(env.PATH ?? "", join(home, "bin")) : "";
    for (let i = 1; i <= machines; i++) {
      const at = join(home, "machines", String(i));
      for (const folder of ["user", "gh"]) mkdirSync(join(at, folder), { recursive: true });
      const port = await nextPort();
      const machineEnv: NodeJS.ProcessEnv = {
        ...env,
        PATH: machinesPath,
        // Not signed in to GitHub: many runners asking with the developer's login would use up its requests.
        GH_CONFIG_DIR: join(at, "gh"),
        [brandEnv("PORT")]: String(port),
        [brandEnv("HOME")]: join(at, "data"),
        [brandEnv("USER_HOME")]: join(at, "user"),
      };
      for (const name of [brandEnv("WEB_PORT"), "GH_TOKEN", "GITHUB_TOKEN"]) delete machineEnv[name];
      const child = run(`machine ${i}`, [...watching, serverMain, "--runner"], serverDir, machineEnv);
      children.push(child);
      if (child.pid) many.push({ env: machineEnv, port, pid: child.pid });
    }
  }

  if (webPort === null) {
    // The Cortex serves the build itself.
  } else if (prod) {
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
    ...(bundle ? { bundle } : {}),
    ...(boards ? { boards } : {}),
    ...(inspectPort !== null ? { inspectPort } : {}),
    ...(live ? {} : { signIn: standIn ? ("stand-in" as const) : ("local" as const) }),
    ...(localRunnerPort !== null ? { localRunner: { port: localRunnerPort, home: localRunnerHome } } : {}),
    ...(runnerPort !== null
      ? { runner: { url: `http://127.0.0.1:${runnerPort}`, port: runnerPort, home: runnerHome } }
      : {}),
    ...(many.length > 0 ? { machines: many.map(({ pid, port }) => ({ pid, port })) } : {}),
    url,
    serverPort,
    webPort,
    home,
  };
  writeFileSync(stateFile, JSON.stringify(state, null, 2));

  try {
    if (!live) await waitFor(`${serverUrl}/api/health`, isOurHealth, "the sandbox's Cortex");
    if (state.localRunner) {
      // Started once the Cortex listens, and joined to it by itself.
      const runnerUrl = `http://127.0.0.1:${state.localRunner.port}`;
      await waitFor(`${runnerUrl}/api/health`, isOurs("runner"), "this computer's runner");
      await waitFor(`${runnerUrl}${CONNECTION_PATH}`, isConnected, "this computer's runner's connection");
    }
    // Joined as a remote machine is: a code made on the Cortex by its owner (a page of it, which is what Origin says),
    // then `connect <url> <code>` on the machine, which the running runner follows.
    const joinRunner = async (runnerUrl: string, who: string, connectEnv: NodeJS.ProcessEnv) => {
      const res = await fetch(`${serverUrl}${JOIN_CODES_PATH}`, { method: "POST", headers: { Origin: serverUrl } });
      if (!res.ok) throw new Error(`the Cortex made no join code (${res.status}: ${await res.text()})`);
      const { code } = NewJoinCode.parse(await res.json());
      await waitFor(`${runnerUrl}/api/health`, isOurs("runner"), who);
      const command = bundle ? [serverMain] : [tsxBin, serverMain];
      let exit = 1;
      // A Cortex busy with many machines may take longer to answer than the command waits.
      for (let tries = 0; tries < 5 && exit !== 0; tries++) {
        exit = await runToEnd("connect", [...command, "connect", serverUrl, code], connectEnv);
      }
      if (exit !== 0) throw new Error(`${who} didn't connect (code ${exit})`);
      await waitFor(`${runnerUrl}${CONNECTION_PATH}`, isConnected, `the connection of ${who}`);
    };
    if (state.runner && runnerEnv) await joinRunner(state.runner.url, "the sandbox's second runner", runnerEnv);
    // One after another: the Cortex keeps one code at a time.
    for (const [i, machine] of many.entries()) {
      await joinRunner(`http://127.0.0.1:${machine.port}`, `machine ${i + 1}`, machine.env);
      if (!numbered) await giveOwnName(serverUrl, `build-${i + 1}`);
    }
    if (webPort !== null) {
      await waitFor(url, async (res) => res.ok, "Vite");
      // Through Vite's proxy too, so the ready line means the board can actually load its data.
      await waitFor(`http://127.0.0.1:${webPort}/api/health`, isOurHealth, "Vite's proxy");
    } else {
      // Asked for as a browser does, which is sent to sign in first.
      await waitFor(url, async (res) => res.ok, "the Cortex's web app", { accept: "text/html" });
    }
  } catch (error) {
    console.error(`[sandbox] ${(error as Error).message}`);
    shutdown(1);
    return;
  }
  // The Stats page's Plan limits, which would otherwise read the developer's own CLI logins. The stand-in's Cortex
  // takes nothing without signing in, so it has none.
  if (state.signIn === "local" && (seed === "showcase" || seed === "stats")) {
    const { demoProviderLimits } = await import("../src/dev/providerLimitsDemo.ts");
    const body = JSON.stringify({ providers: demoProviderLimits(Date.now()) });
    // Cortex has no CLIs: the page shows what each runner reads, so each of them answers the demo's too.
    const servers = [
      { at: serverUrl, origin: url.replace(/\/$/, "") },
      ...(state.localRunner ? [`http://127.0.0.1:${state.localRunner.port}`] : []).map((at) => ({ at, origin: at })),
      ...(state.runner ? [{ at: state.runner.url, origin: state.runner.url }] : []),
    ];
    for (const { at, origin } of servers) {
      try {
        const res = await fetch(`${at}/api/demo/provider-limits`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", Origin: origin },
          body,
        });
        if (!res.ok) throw new Error(`${at} answered ${res.status}`);
      } catch (error) {
        console.error(`[sandbox] couldn't seed plan limits: ${(error as Error).message}`);
      }
    }
  }
  console.log(`${READY_PREFIX} ${JSON.stringify(state)}`);
  const how =
    state.signIn === "stand-in"
      ? "; sign in as the owner there"
      : state.signIn === "local"
        ? ": this computer is the owner, with no credential"
        : "";
  console.log(`[sandbox] open ${url}${how}  ·  stop with \`pnpm sandbox stop\` (or Ctrl+C)`);
  if (state.localRunner) {
    console.log(
      `[sandbox] this computer's runner at port ${state.localRunner.port} (data in ${state.localRunner.home})`,
    );
  }
  if (state.runner) console.log(`[sandbox] second runner at ${state.runner.url} (data in ${state.runner.home})`);
  if (state.machines) console.log(`[sandbox] ${state.machines.length} more machines, joined and with nothing to do`);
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
else fail(`unknown command "${command}" (${USAGE})`);
