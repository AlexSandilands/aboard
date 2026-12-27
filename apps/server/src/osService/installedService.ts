import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path/posix";
import { brandEnv } from "@repo/contracts";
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

/** The settings the installed service was given; null when none is installed. */
function installedSettings(env: NodeJS.ProcessEnv): Record<string, string> | null {
  if (process.platform === "win32") return null;
  const nothing = { command: [], environment: {}, logFile: "" };
  const { path } = serviceFileOf(nothing, { platform: process.platform, userHome: homedir(), env });
  return existsSync(path) ? keptEnv(serviceEnvironment(readFileSync(path, "utf8"))) : null;
}

/**
 * The environment with the settings the installed service was given, where it has none of its own: from a bare shell, a
 * command then finds the runner, and so the machine, this computer has.
 */
export function withServiceSettings(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.entries(installedSettings(env) ?? {});
  return { ...env, ...Object.fromEntries(kept.filter(([key]) => !env[key]?.trim())) };
}

/** What says which runner it is, and where it listens. They go together: a shell may name another runner by them. */
const RUNNER_SETTINGS = new Set(["HOME", "PORT", "BIND"].map((name) => brandEnv(name)));

/**
 * The same, but about the installed service's own runner even where the shell names another: its folder and where it
 * listens are the service's, or the defaults where it was given none. `env` as it is when no service is installed.
 */
export function ofInstalledService(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!installedSettings(env)) return env;
  return withServiceSettings(Object.fromEntries(Object.entries(env).filter(([key]) => !RUNNER_SETTINGS.has(key))));
}
