import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  SERVICE_FLAG,
  SERVICE_SWITCHES_FILE,
  SYSTEMD_UNIT,
  ServiceSwitches,
  brandEnv,
  standaloneRunner,
  type ServicePart,
} from "@repo/contracts";

// The machine's background service (docs/features/fleet.md#the-service), as the app sees it. When it runs the server the
// app would (the local board, this computer's Cortex or the runner), the app uses that one and starts none of its own: a
// second would fight it over the data dir.

export interface ServiceFiles {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
}

const here = (): ServiceFiles => ({ env: process.env, home: homedir(), platform: process.platform });

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/**
 * Whether the service is installed on this machine with `part` switched on. The runner counts only while it runs by
 * itself: inside the service's Cortex it isn't one the app could use alone. Only Linux has it.
 */
export function serviceRuns(part: ServicePart, { env, home, platform }: ServiceFiles = here()): boolean {
  if (platform !== "linux") return false;
  const unit = read(join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", SYSTEMD_UNIT));
  // One from before the service held both runs the runner alone, whatever the switches say.
  if (!unit?.includes(SERVICE_FLAG)) return false;
  const text = read(join(env[brandEnv("RUNNER_HOME")] || join(home, `.${BRAND.id}-runner`), SERVICE_SWITCHES_FILE));
  try {
    const switches = ServiceSwitches.parse(JSON.parse(text ?? "{}"));
    return part === "runner" ? standaloneRunner(switches) : switches[part];
  } catch {
    return false;
  }
}

/** Starts the service, which does nothing when it runs. Resolves to what went wrong, or null. */
export function startService(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("systemctl", ["--user", "start", SYSTEMD_UNIT], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) => resolve(code === 0 ? null : stderr.trim() || `systemctl exited with ${code}`));
  });
}
