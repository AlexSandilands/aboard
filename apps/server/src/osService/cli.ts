import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
// POSIX paths whatever the host: services exist only on Linux and macOS, and tests run on Windows too.
import { dirname, join } from "node:path/posix";
import {
  BRAND,
  DEFAULT_RUNNER_PORT,
  LAUNCHD_LABEL,
  SERVER_LAUNCHER_NAME,
  SERVICE_FLAG,
  SYSTEMD_UNIT,
  ServicePart,
  brandEnv,
  standaloneRunner,
  type ServerRole,
  type ServiceSwitches,
} from "@repo/contracts";
import { defaultHomeDir, serviceRunnerHome } from "../config.ts";
import { installRoot } from "../releaseInstall.ts";
import { runningServer } from "../serverFile.ts";
import { updateLine } from "../updates/mark.ts";
import type { ServiceFile, ServiceSpec } from "./definitions.ts";
import { serviceFileOf, withServiceSettings } from "./installedService.ts";
import { keptEnv } from "./keptEnv.ts";
import { readSwitches, writeSwitches } from "./switches.ts";

// `<id>-server service install | uninstall | status`: runs the runner and this computer's Cortex as a background service
// of the user's, so they outlive the SSH session or terminal that started them (docs/features/fleet.md#the-service).
// `service runner | cortex on | off` switches each.

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Everything the commands touch outside this file, so tests can fake the OS. */
export interface ServiceDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  userHome: string;
  uid: number;
  user: string;
  /** How to start this server again: the release's launcher, or Node on the bundle. Null when run from source. */
  serverCommand: string[] | null;
  /** The runner's data dir, where it records the URL it listens on. */
  dataDir: string;
  run(command: string, args: string[]): CommandResult;
  /** Writes a file, making its folder. */
  writeFile(path: string, contents: string): void;
  mkdir(path: string): void;
  removeFile(path: string): void;
  exists(path: string): boolean;
  /** A file's contents, or null when it doesn't exist. */
  readFile(path: string): string | null;
  /** The URL of the runner answering on the data dir, or null (none, or a board there). */
  runnerUrl(): Promise<string | null>;
  /** The process that runner is in, or null when none answers. */
  runnerPid(): Promise<number | null>;
  /** How far Cortex's update of itself is, or how the last one ended (ADR 0057); null when there was none. */
  update(): string | null;
  /** The URL of the Cortex answering on this computer's Cortex data dir, whoever started it, or null. */
  cortexUrl(): Promise<string | null>;
  switches(): ServiceSwitches;
  setSwitches(switches: ServiceSwitches): void;
  sleep(ms: number): Promise<void>;
  out(line: string): void;
}

const READY_TIMEOUT_MS = 20_000;
const SERVICE = `${SERVER_LAUNCHER_NAME} service`;

function spec(deps: ServiceDeps, command: string[]): ServiceSpec {
  const environment: Record<string, string> = {
    ...(deps.env.PATH ? { PATH: deps.env.PATH } : {}),
    ...keptEnv(deps.env),
  };
  // How the runner knows a service will start it again when it exits to update (fleet/runner/selfUpdate.ts).
  environment[brandEnv("SERVICE")] = "1";
  return { command: [...command, SERVICE_FLAG], environment, logFile: join(deps.dataDir, "logs", "runner.log") };
}

const serviceFile = (deps: ServiceDeps, command: string[]): ServiceFile => serviceFileOf(spec(deps, command), deps);

/** The service file's path, which doesn't depend on the command. */
export const servicePath = (deps: ServiceDeps) => serviceFile(deps, []).path;

const supported = (platform: NodeJS.Platform) => platform === "linux" || platform === "darwin";

const where = (deps: ServiceDeps) =>
  deps.platform === "darwin"
    ? `the log is ${join(deps.dataDir, "logs", "runner.log")}`
    : `see its log with \`journalctl --user -u ${SYSTEMD_UNIT}\``;

class ServiceError extends Error {}

function must(deps: ServiceDeps, command: string, args: string[]): string {
  const result = deps.run(command, args);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new ServiceError(`\`${command} ${args.join(" ")}\` failed${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

/** Whether systemd keeps this user's services running while they are logged out. */
function lingering(deps: ServiceDeps): boolean {
  return deps.run("loginctl", ["show-user", deps.user, "--property=Linger", "--value"]).stdout.trim() === "yes";
}

const launchdTarget = (deps: ServiceDeps) => `gui/${deps.uid}`;

const agentTarget = (deps: ServiceDeps) => `${launchdTarget(deps)}/${LAUNCHD_LABEL}`;

/** How long launchd may take to let go of an agent it unloads: the time that has to close its servers, and some more. */
const UNLOAD_MS = 30_000;

/**
 * Unloads the agent and waits for launchd to let go of it: `bootout` returns while the old one may still be
 * stopping, and a `bootstrap` meanwhile fails.
 */
async function bootOut(deps: ServiceDeps): Promise<void> {
  deps.run("launchctl", ["bootout", agentTarget(deps)]);
  await unloaded(deps);
}

async function unloaded(deps: ServiceDeps): Promise<void> {
  for (let waited = 0; waited < UNLOAD_MS && serviceRunning(deps); waited += 250) await deps.sleep(250);
}

const OK: CommandResult = { status: 0, stdout: "", stderr: "" };

/** What launchctl answers while the agent is still stopping (EINPROGRESS). */
const IN_PROGRESS = 36;

/**
 * Stops the installed service and keeps it off at the next login, with its file left in place. It may still be stopping
 * as this returns. A Mac loads every agent in the folder at login, so there it is disabled as well as unloaded.
 */
export function turnOff(deps: ServiceDeps): CommandResult {
  if (deps.platform !== "darwin") return deps.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
  const disabled = deps.run("launchctl", ["disable", agentTarget(deps)]);
  if (disabled.status !== 0 || !serviceRunning(deps)) return disabled;
  const result = deps.run("launchctl", ["bootout", agentTarget(deps)]);
  return result.status === IN_PROGRESS ? OK : result;
}

/** Starts the installed service, now and at each login. Does nothing to one that runs. */
export async function turnOn(deps: ServiceDeps): Promise<CommandResult> {
  if (deps.platform !== "darwin") return deps.run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
  const enabled = deps.run("launchctl", ["enable", agentTarget(deps)]);
  if (enabled.status !== 0) return enabled;
  if (!serviceRunning(deps)) return deps.run("launchctl", ["bootstrap", launchdTarget(deps), servicePath(deps)]);
  // Loaded, but it may have ended.
  return servicePid(deps) === 0 ? deps.run("launchctl", ["kickstart", agentTarget(deps)]) : OK;
}

/** Turns the service off and puts its file back to `contents` (null: none), for `turnOn` to go by. */
export async function putBackFile(deps: ServiceDeps, contents: string | null): Promise<void> {
  const path = servicePath(deps);
  turnOff(deps);
  if (deps.platform === "darwin") await unloaded(deps);
  if (contents === null) deps.removeFile(path);
  else deps.writeFile(path, contents);
  if (deps.platform !== "darwin") deps.run("systemctl", ["--user", "daemon-reload"]);
}

/** Whether the service itself is running, as opposed to a runner someone started by hand. */
export function serviceRunning(deps: ServiceDeps): boolean {
  if (deps.platform === "darwin") {
    return deps.run("launchctl", ["print", agentTarget(deps)]).status === 0;
  }
  return deps.run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]).stdout.trim() === "active";
}

/** The command that stops the service and leaves it installed, with its settings. */
export const stopCommand = (deps: ServiceDeps): string =>
  deps.platform === "darwin" ? `launchctl bootout ${agentTarget(deps)}` : `systemctl --user stop ${SYSTEMD_UNIT}`;

/**
 * The service's process, which holds the servers it runs: null when the OS doesn't say, and 0 when it says there is none,
 * as of a launchd agent that is loaded and has ended.
 */
export function servicePid(deps: ServiceDeps): number | null {
  if (deps.platform === "darwin") {
    const { stdout } = deps.run("launchctl", ["print", agentTarget(deps)]);
    const pid = /^\s*pid = (\d+)$/m.exec(stdout)?.[1];
    if (pid) return Number(pid);
    const state = /^\s*state = (.+)$/m.exec(stdout)?.[1];
    return state && state !== "running" ? 0 : null;
  }
  const { stdout } = deps.run("systemctl", ["--user", "show", SYSTEMD_UNIT, "--property=MainPID", "--value"]);
  return Number(stdout.trim()) || null;
}

/**
 * Whether the runner that answers is the service's, by itself or inside its Cortex. The service runs on with its runner
 * switched off, and waits while the desktop app's is on the same data dir, so that it runs says nothing of whose it is.
 */
export async function runnerIsServices(deps: ServiceDeps): Promise<boolean> {
  if (!serviceRunning(deps)) return false;
  const [service, runner] = [servicePid(deps), await deps.runnerPid()];
  if (service !== null && runner !== null) return service === runner;
  const switches = deps.switches();
  return switches.runner || switches.cortex;
}

/**
 * Puts things back after a failed install: the service file that was there before (with its service started
 * again), or none. Best effort: the error that got us here is what gets reported.
 */
function rollBack(deps: ServiceDeps, path: string, previous: string | null): "removed" | "restored" | "not restarted" {
  if (deps.platform === "darwin") {
    if (previous === null) {
      deps.removeFile(path);
      return "removed";
    }
    deps.writeFile(path, previous);
    return deps.run("launchctl", ["bootstrap", launchdTarget(deps), path]).status === 0 ? "restored" : "not restarted";
  }
  if (previous === null) {
    deps.run("systemctl", ["--user", "disable", SYSTEMD_UNIT]);
    deps.removeFile(path);
    deps.run("systemctl", ["--user", "daemon-reload"]);
    return "removed";
  }
  deps.writeFile(path, previous);
  deps.run("systemctl", ["--user", "daemon-reload"]);
  return deps.run("systemctl", ["--user", "restart", SYSTEMD_UNIT]).status === 0 ? "restored" : "not restarted";
}

/** Why a Mac can't run the service now, or null: a LaunchAgent lives in the user's desktop session, which an SSH login alone doesn't have. */
function noDesktopSession(deps: ServiceDeps): string | null {
  if (deps.platform !== "darwin" || deps.run("launchctl", ["print", launchdTarget(deps)]).status === 0) return null;
  return (
    `${deps.user} has no desktop session on this Mac, and the runner's LaunchAgent runs only in one. Log in at ` +
    "the Mac (or turn on automatic login), then install again."
  );
}

/** Why this computer can't have the background service, or null. Asks the OS and changes nothing. */
export function cantInstall(deps: ServiceDeps): string | null {
  if (!supported(deps.platform)) return `There's no background service on ${deps.platform}.`;
  if (deps.platform === "darwin") return noDesktopSession(deps);
  const systemd = deps.run("systemctl", ["--user", "show-environment"]);
  if (systemd.status === 0) return null;
  const detail = (systemd.stderr || systemd.stdout).trim().split("\n")[0];
  return (
    `The runner is a systemd service of ${deps.user}'s, and systemd doesn't answer for ${deps.user} here` +
    `${detail ? ` (${detail})` : ""}. Log in as ${deps.user} itself, at the computer or over SSH, rather than with su or sudo.`
  );
}

async function install(deps: ServiceDeps, dryRun: boolean, cortex: boolean): Promise<number> {
  if (!deps.serverCommand) {
    throw new ServiceError(
      `run \`service install\` from the release's bin/${BRAND.id}-server, so the service has a command to start`,
    );
  }
  const file = serviceFile(deps, deps.serverCommand);
  const commands: Array<[string, string[]]> =
    deps.platform === "darwin"
      ? [
          // One that was switched off is disabled, and launchd loads no such agent.
          ["launchctl", ["enable", agentTarget(deps)]],
          ["launchctl", ["bootstrap", launchdTarget(deps), file.path]],
        ]
      : [
          ["systemctl", ["--user", "daemon-reload"]],
          ["systemctl", ["--user", "enable", SYSTEMD_UNIT]],
          // restart rather than start, so a reinstall runs the new command.
          ["systemctl", ["--user", "restart", SYSTEMD_UNIT]],
        ];
  if (dryRun) {
    if (cortex) deps.out("Would switch on the local Cortex, with this machine's runner inside it.");
    deps.out(`Would write ${file.path}:\n\n${file.contents}`);
    for (const [command, args] of commands) deps.out(`Would run: ${command} ${args.join(" ")}`);
    if (deps.platform === "linux") deps.out(`Would run: loginctl enable-linger ${deps.user} (if linger is off)`);
    return 0;
  }

  const noSession = noDesktopSession(deps);
  if (noSession) throw new ServiceError(noSession);
  // One started by hand would hold the port, and the service would fail to start behind it while the wait below
  // found the other one answering.
  const running = await deps.runnerUrl();
  if (running && !serviceRunning(deps)) {
    throw new ServiceError(`A runner is already running at ${running}, not as the service. Stop it, then install.`);
  }
  // Likewise a Cortex on its port: the service's would refuse to start, and the wait below would find that one answering.
  // It is the service's own only if the service runs with its Cortex switched on.
  const cortexRunning = cortex || deps.switches().cortex ? await deps.cortexUrl() : null;
  if (cortexRunning && !(serviceRunning(deps) && deps.switches().cortex)) {
    throw new ServiceError(
      `A Cortex is already running at ${cortexRunning}, not as the service. Stop it, then install.`,
    );
  }

  // Before the service starts, so it starts Cortex at once. Kept if the install fails: `install` again picks it up.
  if (cortex && !deps.switches().cortex) {
    deps.setSwitches({ ...deps.switches(), cortex: true });
    deps.out("Switched on the local Cortex, with this machine's runner inside it.");
  }
  const previous = deps.readFile(file.path);
  deps.writeFile(file.path, file.contents);
  deps.out(`Wrote ${file.path}`);
  // Both come from this shell's variables; a reinstall without them goes back to the defaults.
  deps.out(`Data dir ${deps.dataDir}, port ${deps.env[brandEnv("PORT")] ?? DEFAULT_RUNNER_PORT}`);
  // launchd opens the log before the runner starts, and doesn't make its folder.
  if (deps.platform === "darwin") deps.mkdir(join(deps.dataDir, "logs"));
  // A loaded agent must be booted out before it can be bootstrapped again; not loaded is fine.
  if (deps.platform === "darwin") await bootOut(deps);
  try {
    for (const [command, args] of commands) must(deps, command, args);
  } catch (error) {
    // Not left half set up, and a reinstall that failed leaves the service that worked before.
    const rolledBack = rollBack(deps, file.path, previous);
    if (error instanceof ServiceError && rolledBack !== "removed") {
      error.message +=
        rolledBack === "restored"
          ? "; the previous service was put back"
          : "; the previous service file was put back, but it didn't start again";
    }
    throw error;
  }

  if (deps.platform === "linux" && !lingering(deps)) {
    const linger = deps.run("loginctl", ["enable-linger", deps.user]);
    if (linger.status === 0) deps.out("Turned on linger, so the service keeps running after you log out.");
    else {
      deps.out(
        `Linger is off and couldn't be turned on (${(linger.stderr || "no permission").trim()}), so the service stops ` +
          `when you log out. An admin can turn it on: sudo loginctl enable-linger ${deps.user}`,
      );
    }
  }

  const switches = deps.switches();
  let answering = true;
  // Cortex's runner starts once Cortex listens, so Cortex is waited for first.
  for (const part of [...ServicePart.options].reverse()) {
    if (!switches[part]) continue;
    const url = await until(deps, () => urlOf(deps, part), Boolean);
    if (url) deps.out(`The ${BRAND.name} ${NAMES[part]} is running at ${url}${inCortex(switches, part)}.`);
    else {
      deps.out(`The service is installed but the ${NAMES[part]} isn't answering yet; ${where(deps)}.`);
      answering = false;
    }
  }
  if (!switches.runner && !switches.cortex) deps.out("The runner and the local Cortex are both switched off.");
  return answering ? 0 : 1;
}

const NAMES: Record<ServicePart, string> = { runner: "runner", cortex: "local Cortex" };

const urlOf = (deps: ServiceDeps, part: ServicePart) => (part === "runner" ? deps.runnerUrl() : deps.cortexUrl());

/** Said of the runner while it runs inside Cortex rather than by itself. */
const inCortex = (switches: ServiceSwitches, part: ServicePart) =>
  part === "runner" && switches.cortex ? ", inside the local Cortex" : "";

/** Reads until it is as wanted or the time is up, and returns what was read last. */
async function until<T>(deps: ServiceDeps, read: () => Promise<T>, wanted: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (wanted(value) || Date.now() > deadline) return value;
    await deps.sleep(500);
  }
}

/** `service runner | cortex on | off`. The running service follows the file; nothing here talks to it. */
async function switchPart(deps: ServiceDeps, part: ServicePart, on: boolean, now: boolean): Promise<number> {
  const name = NAMES[part];
  const was = deps.switches();
  if (part === "runner" && was.cortex) {
    deps.setSwitches({ ...was, runner: on, now: was.now.filter((ending) => ending !== part) });
    deps.out(
      `Saved, but the runner runs inside the local Cortex while that is switched on, whatever this switch says. ` +
        `\`${SERVICE} cortex off\` stops both, and the runner then follows this switch.`,
    );
    return 0;
  }
  // One that answers though the service has it off is someone else's: the desktop app's own, or one started by hand.
  const other = on && !was[part] ? await urlOf(deps, part) : null;
  const others = was.now.filter((ending) => ending !== part);
  deps.setSwitches({ ...was, [part]: on, now: !on && now ? [...others, part] : others });
  const path = servicePath(deps);
  const unit = deps.readFile(path);
  if (unit === null || !serviceRunning(deps)) {
    const how = unit === null ? "once it is installed" : "once it runs";
    deps.out(`The ${name} is switched ${on ? "on" : "off"} in the background service, ${how}: \`${SERVICE} install\`.`);
    return 0;
  }
  if (!unit.includes(SERVICE_FLAG)) {
    deps.out(
      `Saved, but the installed service is from an earlier version and runs the runner alone. Install it again: ` +
        `\`${SERVICE} install\`.`,
    );
    return 1;
  }
  if (other) {
    deps.out(
      `Another ${name} is running at ${other}, the app's own perhaps. The service starts its own when that ends.`,
    );
    return 0;
  }
  const url = await until(
    deps,
    () => urlOf(deps, part),
    (found) => Boolean(found) === on,
  );
  if (on) {
    deps.out(url ? `The ${name} is running at ${url}.` : `The ${name} isn't answering yet; ${where(deps)}.`);
    return url ? 0 : 1;
  }
  deps.out(
    url
      ? `The ${name} still has runs going and stops when they have ended. To end them now: \`${SERVICE} ${part} off --now\`.`
      : `The ${name} has stopped. What it holds is kept.`,
  );
  return 0;
}

function uninstall(deps: ServiceDeps): number {
  const path = servicePath(deps);
  if (!deps.exists(path)) {
    deps.out("The service isn't installed.");
    return 0;
  }
  if (deps.platform === "darwin") {
    deps.run("launchctl", ["bootout", agentTarget(deps)]);
    deps.removeFile(path);
  } else {
    // Fails when the unit is already gone from systemd; the file is removed either way.
    deps.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
    deps.removeFile(path);
    must(deps, "systemctl", ["--user", "daemon-reload"]);
  }
  deps.out(`Stopped the service and removed ${path}. The data dirs are kept (the runner's is ${deps.dataDir}).`);
  if (deps.platform === "linux" && lingering(deps)) {
    deps.out(`Linger stays on, as other services may need it: sudo loginctl disable-linger ${deps.user} turns it off.`);
  }
  return 0;
}

async function status(deps: ServiceDeps): Promise<number> {
  const path = servicePath(deps);
  const installed = deps.exists(path);
  deps.out(`Service: ${installed ? path : "not installed"}`);
  if (installed && deps.platform === "darwin") {
    const print = deps.run("launchctl", ["print", agentTarget(deps)]);
    const state = /^\s*state = (.+)$/m.exec(print.stdout)?.[1];
    deps.out(`launchd: ${print.status === 0 ? (state ?? "loaded") : "not loaded"}`);
  } else if (installed) {
    const active = deps.run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]).stdout.trim() || "unknown";
    const enabled = deps.run("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT]).stdout.trim() || "unknown";
    deps.out(`systemd: ${active}, ${enabled}`);
    deps.out(`Linger: ${lingering(deps) ? "on" : "off (the service stops when you log out)"}`);
  }
  const switches = deps.switches();
  let healthy = installed;
  for (const part of ServicePart.options) {
    const url = await urlOf(deps, part);
    const label = { runner: "Runner", cortex: "Local Cortex" }[part];
    const on = part === "runner" ? standaloneRunner(switches) : switches[part];
    const state = part === "runner" && switches.cortex ? "inside the local Cortex" : `switched ${on ? "on" : "off"}`;
    deps.out(`${label}: ${state}, ${url ? `answering at ${url}` : "not answering"}`);
    // The runner inside Cortex isn't waited for: Cortex says why it isn't running in its own log.
    if (on && !url) {
      healthy = false;
      if (installed) deps.out(`The service is installed but the ${NAMES[part]} isn't answering; ${where(deps)}.`);
    }
  }
  const update = deps.update();
  if (update) deps.out(`Update of Cortex: ${update}`);
  return healthy ? 0 : 1;
}

const USAGE =
  `Usage: ${SERVICE} install [--cortex] [--dry-run] | uninstall | status | runner on|off [--now] | ` +
  "cortex on|off [--now]";

/** The part and state `args` ask for, or null when they aren't a switch. */
function switchOf(args: string[]): { part: ServicePart; on: boolean; now: boolean } | null {
  const [name, state, ...flags] = args;
  const part = ServicePart.safeParse(name);
  if (!part.success || (state !== "on" && state !== "off")) return null;
  const now = flags.length === 1 && flags[0] === "--now" && state === "off";
  return flags.length === 0 || now ? { part: part.data, on: state === "on", now } : null;
}

/** An install gives the service this shell's settings; the other commands are about the service that is there. */
const depsFor = ([command]: string[]): ServiceDeps =>
  defaultDeps(command === "install" ? process.env : withServiceSettings());

export async function runServiceCommand(args: string[], deps: ServiceDeps = depsFor(args)): Promise<number> {
  const [command, ...flags] = args;
  const dryRun = flags.includes("--dry-run");
  const cortex = flags.includes("--cortex");
  const unknown = flags.find((flag) => !["--dry-run", "--cortex"].includes(flag) || command !== "install");
  const change = switchOf(args);
  if (!change && (!command || !["install", "uninstall", "status"].includes(command) || unknown !== undefined)) {
    deps.out(USAGE);
    return 2;
  }
  if (!supported(deps.platform)) {
    deps.out(
      `There's no background service on ${deps.platform}; run \`${BRAND.id}-server --cortex\` (this computer's Cortex ` +
        `and its runner) or \`${BRAND.id}-server --runner\` (the runner alone) yourself instead.`,
    );
    return 1;
  }
  try {
    if (change) return await switchPart(deps, change.part, change.on, change.now);
    if (command === "install") return await install(deps, dryRun, cortex);
    if (command === "uninstall") return uninstall(deps);
    return await status(deps);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    deps.out(error.message);
    return 1;
  }
}

/** The command that started this process, so the service can start it again. */
function currentServerCommand(env: NodeJS.ProcessEnv): string[] | null {
  // The release's launcher passes its own path, which stays put when the release behind a symlink changes.
  const launcher = env[brandEnv("LAUNCHER")];
  if (launcher) return [launcher];
  const script = process.argv[1];
  // From source (tsx), the entry is a .ts file plain Node can't run.
  return script?.endsWith(".mjs") ? [process.execPath, script] : null;
}

const readIfThere = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

export function defaultDeps(env: NodeJS.ProcessEnv = process.env): ServiceDeps {
  // Not loadConfig, which makes the folder: `status` or a dry run shouldn't leave one behind.
  // As serviceConfigs: a `HOME` that isn't the runner's is Cortex's to read the old boards from.
  const dataDir = serviceRunnerHome(env);
  const cortexDir = env[brandEnv("CORTEX_HOME")] ?? defaultHomeDir("cortex");
  const answering = async (dir: string, role: ServerRole) => {
    const running = await runningServer(dir);
    return running?.health.role === role ? running : null;
  };
  return {
    platform: process.platform,
    env,
    userHome: homedir(),
    uid: process.getuid?.() ?? 0,
    user: userInfo().username,
    serverCommand: currentServerCommand(env),
    dataDir,
    run: (command, args) => {
      const result = spawnSync(command, args, { encoding: "utf8" });
      return {
        status: result.error ? null : result.status,
        stdout: result.stdout ?? "",
        stderr: result.error?.message ?? result.stderr ?? "",
      };
    },
    writeFile: (path, contents) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    },
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    removeFile: (path) => rmSync(path, { force: true }),
    exists: existsSync,
    readFile: readIfThere,
    runnerUrl: async () => (await answering(dataDir, "runner"))?.url ?? null,
    runnerPid: async () => (await answering(dataDir, "runner"))?.pid ?? null,
    update: () => {
      const root = installRoot(env[brandEnv("LAUNCHER")]);
      return root && updateLine(root);
    },
    cortexUrl: async () => (await answering(cortexDir, "cortex"))?.url ?? null,
    switches: () => readSwitches(dataDir),
    setSwitches: (switches) => writeSwitches(dataDir, switches),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (line) => console.log(line),
  };
}
