import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  CORTEX_SIGN_IN_FILE,
  LAUNCHD_LABEL,
  SERVER_MOVED_FILE,
  SERVICE_FLAG,
  ServiceMovedNotice,
  SERVICE_SWITCHES_FILE,
  SYSTEMD_UNIT,
  ServiceSwitches,
  brandEnv,
  standaloneRunner,
  type ServicePart,
} from "@repo/contracts";

// The machine's background service (docs/features/fleet.md#the-service), as the app sees it. When it runs the server the
// app would (this computer's Cortex or the runner), the app uses that one and starts none of its own: a second would
// fight it over the data dir.

export interface ServiceFiles {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
}

const here = (): ServiceFiles => ({ env: process.env, home: homedir(), platform: process.platform });

/** The runner's data dir, where the service keeps its switches. */
const runnerHome = ({ env, home }: ServiceFiles): string =>
  env[brandEnv("RUNNER_HOME")] || join(home, `.${BRAND.id}-runner`);

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** The service's file, as the server's `service install` writes it (apps/server/src/osService/definitions.ts); null on Windows. */
function servicePath({ env, home, platform }: ServiceFiles): string | null {
  if (platform === "linux") return join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", SYSTEMD_UNIT);
  return platform === "darwin" ? join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`) : null;
}

function serviceFile(files: ServiceFiles): string | null {
  const path = servicePath(files);
  return path && read(path);
}

/**
 * Whether the service is installed on this machine with `part` switched on. The runner counts only while it runs by
 * itself: inside the service's Cortex it isn't one the app could use alone. Windows has none.
 */
export function serviceRuns(part: ServicePart, files: ServiceFiles = here()): boolean {
  const unit = serviceFile(files);
  if (unit === null) return false;
  // One from before the service held both runs the runner alone, whatever the switches say.
  if (!unit.includes(SERVICE_FLAG)) return part === "runner" && /[">]--runner["<]/.test(unit);
  const text = read(join(runnerHome(files), SERVICE_SWITCHES_FILE));
  try {
    const switches = ServiceSwitches.parse(JSON.parse(text ?? "{}"));
    return part === "runner" ? standaloneRunner(switches) : switches[part];
  } catch {
    return false;
  }
}

/**
 * Where the server went, when the service's Cortex stopped because the whole server moved (ADR 0043): the app follows it
 * there, then `forgetMovedServer`. Null when it didn't, or the notice can't be read.
 */
export function movedServer(files: ServiceFiles = here()): string | null {
  const text = read(join(runnerHome(files), SERVER_MOVED_FILE));
  if (text === null) return null;
  try {
    return ServiceMovedNotice.parse(JSON.parse(text)).url;
  } catch {
    return null;
  }
}

export function forgetMovedServer(files: ServiceFiles = here()): void {
  rmSync(join(runnerHome(files), SERVER_MOVED_FILE), { force: true });
}

/**
 * The address of the Cortex the service runs, as an origin, when a server move brought it here (ADR 0043). It answers
 * there only, never on loopback, so the app shows it as it does one elsewhere. Null when the service runs none, or this
 * computer's own. The file holds secrets too, which stay unread.
 */
export function serviceCortexUrl(files: ServiceFiles = here()): string | null {
  if (!serviceRuns("cortex", files)) return null;
  try {
    const stored = JSON.parse(read(join(runnerHome(files), CORTEX_SIGN_IN_FILE)) ?? "null") as {
      kind?: unknown;
      publicUrl?: unknown;
    } | null;
    if (!stored || stored.kind === "local" || typeof stored.publicUrl !== "string") return null;
    return new URL(stored.publicUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Whether the service runs the server the app would for `part`. The runner inside its Cortex counts here: an app that
 * shows that Cortex at its own address uses it, as a second on its data dir couldn't start.
 */
export const serviceHolds = (part: ServicePart, files: ServiceFiles = here()): boolean =>
  serviceRuns(part, files) || (part === "runner" && serviceRuns("cortex", files));

/** Where the service's log is: a command, or on a Mac a file. */
export const serviceLog = (files: ServiceFiles = here()): string =>
  files.platform === "darwin" ? join(runnerHome(files), "logs", "runner.log") : `journalctl --user -u ${SYSTEMD_UNIT}`;

const STOPPING_MS = 30_000;
const LOOK_MS = 500;

/** An AppImage's libraries and programs are the app's own: systemctl is to have the system's. */
export function systemEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { APPDIR: mounted, LD_LIBRARY_PATH: _libraries, ...rest } = env;
  if (!mounted) return env;
  const path = (env.PATH ?? "").split(":").filter((folder) => folder !== mounted && !folder.startsWith(`${mounted}/`));
  return { ...rest, PATH: path.join(":") };
}

/** Runs `systemctl` or `launchctl`; the code is null when it can't be started. */
type Run = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const run: Run = (command, args) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: systemEnv() });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => resolve({ code: null, stdout, stderr: error.message }));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;
const launchdTarget = () => `${launchdDomain()}/${LAUNCHD_LABEL}`;

/** What launchd says of the agent: its state, such as `running`; null when it isn't loaded. */
async function agentState(ask: Run): Promise<string | null> {
  const { code, stdout } = await ask("launchctl", ["print", launchdTarget()]);
  return code === 0 ? (/^\s*state = (.+)$/m.exec(stdout)?.[1] ?? "loaded") : null;
}

/**
 * Whether the service is stopping. launchd has no such state to go by: an agent that is switched off is disabled first and
 * then unloaded, which takes as long as its servers do, so one that is both disabled and still loaded is on its way out.
 */
async function stopping(platform: NodeJS.Platform, ask: Run): Promise<boolean> {
  if (platform !== "darwin") {
    const { stdout } = await ask("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
    return stdout.trim() === "deactivating";
  }
  if ((await agentState(ask)) === null) return false;
  const { stdout } = await ask("launchctl", ["print-disabled", launchdDomain()]);
  return stdout
    .split("\n")
    .some((line) => /=> (disabled|true)$/.test(line.trim()) && line.includes(`"${LAUNCHD_LABEL}"`));
}

/** Waits for a service that is stopping, such as one switched off as the app was closed, until it has stopped. */
export async function serviceStopped(
  files: ServiceFiles = here(),
  ask: Run = run,
  sleep = (ms: number) => new Promise<unknown>((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  if (serviceFile(files) === null) return;
  for (let waited = 0; waited < STOPPING_MS && (await stopping(files.platform, ask)); waited += LOOK_MS)
    await sleep(LOOK_MS);
}

/** Starts the service, which does nothing when it runs. Resolves to what went wrong, or null. */
export async function startService(files: ServiceFiles = here(), ask: Run = run): Promise<string | null> {
  const failed = async (command: string, args: string[]) => {
    const { code, stderr } = await ask(command, args);
    return code === 0 ? null : stderr.trim() || `${command} exited with ${code}`;
  };
  if (files.platform !== "darwin") return failed("systemctl", ["--user", "start", SYSTEMD_UNIT]);
  const state = await agentState(ask);
  if (state === "running") return null;
  // Loaded, but it has ended.
  if (state !== null) return failed("launchctl", ["kickstart", launchdTarget()]);
  // launchd doesn't load one that is disabled, which it is once it was switched off.
  return (
    (await failed("launchctl", ["enable", launchdTarget()])) ??
    (await failed("launchctl", ["bootstrap", launchdDomain(), servicePath(files)!]))
  );
}
