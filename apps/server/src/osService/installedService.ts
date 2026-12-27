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

/**
 * The same, but with the installed service's folder even where the shell names another: what is about that service, which
 * is the only one this computer has, must never look at another runner's folder instead.
 */
export function ofInstalledService(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const settings = installedSettings(env);
  if (!settings) return env;
  const home = brandEnv("HOME");
  const { [home]: _shells, ...rest } = withServiceSettings(env);
  return settings[home] ? { ...rest, [home]: settings[home] } : rest;
}
