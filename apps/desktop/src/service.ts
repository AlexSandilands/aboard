import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  CORTEX_SIGN_IN_FILE,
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

const unitPath = ({ env, home }: Pick<ServiceFiles, "env" | "home">): string =>
  join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", SYSTEMD_UNIT);

/**
 * Whether the service is installed on this machine with `part` switched on. The runner counts only while it runs by
 * itself: inside the service's Cortex it isn't one the app could use alone. Only Linux has it.
 */
export function serviceRuns(part: ServicePart, { env, home, platform }: ServiceFiles = here()): boolean {
  if (platform !== "linux") return false;
  const unit = read(unitPath({ env, home }));
  if (unit === null) return false;
  // One from before the service held both runs the runner alone, whatever the switches say.
  if (!unit.includes(SERVICE_FLAG)) return part === "runner" && unit.includes('"--runner"');
  const text = read(join(runnerHome({ env, home, platform }), SERVICE_SWITCHES_FILE));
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

const STOPPING_MS = 30_000;
const LOOK_MS = 500;

/** An AppImage's libraries and programs are the app's own: systemctl is to have the system's. */
export function systemEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { APPDIR: mounted, LD_LIBRARY_PATH: _libraries, ...rest } = env;
  if (!mounted) return env;
  const path = (env.PATH ?? "").split(":").filter((folder) => folder !== mounted && !folder.startsWith(`${mounted}/`));
  return { ...rest, PATH: path.join(":") };
}

/** What systemd says of the service: `active`, `inactive`, `deactivating` and so on; null when it can't be asked. */
function serviceState(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("systemctl", ["--user", "is-active", SYSTEMD_UNIT], {
      stdio: ["ignore", "pipe", "ignore"],
      env: systemEnv(),
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.once("error", () => resolve(null));
    child.once("close", () => resolve(stdout.trim() || null));
  });
}

/** Waits for a service that is stopping, such as one switched off as the app was closed, until it has stopped. */
export async function serviceStopped(
  { env, home, platform }: ServiceFiles = here(),
  state: () => Promise<string | null> = serviceState,
  sleep = (ms: number) => new Promise<unknown>((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  if (platform !== "linux" || read(unitPath({ env, home })) === null) return;
  for (let waited = 0; waited < STOPPING_MS && (await state()) === "deactivating"; waited += LOOK_MS)
    await sleep(LOOK_MS);
}

/** Starts the service, which does nothing when it runs. Resolves to what went wrong, or null. */
export function startService(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("systemctl", ["--user", "start", SYSTEMD_UNIT], {
      stdio: ["ignore", "ignore", "pipe"],
      env: systemEnv(),
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) => resolve(code === 0 ? null : stderr.trim() || `systemctl exited with ${code}`));
  });
}
