import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path/posix";
import { launchdPlist, serviceEnvironment, systemdUnit, type ServiceFile, type ServiceSpec } from "./definitions.ts";
import { keptEnv } from "./keptEnv.ts";

// The background service as it is installed on this computer. Apart from cli.ts, as config.ts reads it too.

/** The service file for the OS, and where it goes. */
export function serviceFileOf(
  spec: ServiceSpec,
  { platform, userHome, env }: { platform: NodeJS.Platform; userHome: string; env: NodeJS.ProcessEnv },
): ServiceFile {
  if (platform === "darwin") return launchdPlist(spec, userHome);
  return systemdUnit(spec, env.XDG_CONFIG_HOME || join(userHome, ".config"));
}

/**
 * The environment with the settings the installed service was given, where it has none of its own: from a bare shell, a
 * command then finds the runner, and so the machine, this computer has.
 */
export function withServiceSettings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform === "win32") return env;
  const nothing = { command: [], environment: {}, logFile: "" };
  const { path } = serviceFileOf(nothing, { platform: process.platform, userHome: homedir(), env });
  if (!existsSync(path)) return env;
  const kept = Object.entries(keptEnv(serviceEnvironment(readFileSync(path, "utf8"))));
  return { ...env, ...Object.fromEntries(kept.filter(([key]) => !env[key]?.trim())) };
}
