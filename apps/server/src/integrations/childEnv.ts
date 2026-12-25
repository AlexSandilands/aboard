import { homedir } from "node:os";
import { resolve } from "node:path";
import { brandEnv } from "@repo/contracts";

// The environment of every agent, command and script the board or a runner starts. The server's own variables
// (the API token, the runner service's SERVICE and LAUNCHER, HOME, PORT, ROLE...) are the board's, not the child's:
// a runner's SERVICE=1 reaching an agent's test suite made its self-update tests see a service install. Inherited
// git config passed by environment goes too, since a parent's push guard (core.hooksPath) would otherwise apply to
// every git the child runs, test fixtures included. Agents reach the board through their MCP config, not env. The one
// exception is a CLI that reads an MCP server's token only from its environment (Codex): the executor puts the run
// tools' token, and the board's API token when it has one (BOARD_TOKEN_ENV), in its `extra`, never on the command line,
// which other local users can read. Codex hands them on to the commands it runs.

/** Inherited git config given by environment (`git -c` passes it as GIT_CONFIG_PARAMETERS). */
const GIT_CONFIG_ENV = /^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/;

/** Whether `name` is git config passed down by environment. Case-insensitive, as Windows treats names. */
export const isInheritedGitConfig = (name: string): boolean => GIT_CONFIG_ENV.test(name.toUpperCase());

/** Whether `name` is one the child must not inherit. Case-insensitive, as Windows treats names. */
export function isServerOnlyVariable(name: string): boolean {
  return name.toUpperCase().startsWith(brandEnv("").toUpperCase()) || isInheritedGitConfig(name);
}

/**
 * `base` (the server's environment) without the board's own variables and inherited git config, then `extra`
 * applied untouched: the run's own values, such as the push guard's GIT_CONFIG_PARAMETERS or a task id, are kept.
 */
export function childEnvironment(
  extra: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isServerOnlyVariable(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * The environment to run a CLI in that reads or writes the user's own config. A server told that the user's home is
 * another folder (the sandbox) runs it there too, or `mcp add` would write the real config.
 */
export function homeEnvironment(userHome: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = childEnvironment({}, base);
  if (resolve(userHome) === resolve(homedir())) return env;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return { ...env, HOME: userHome, USERPROFILE: userHome };
}

/** Variables that would point git at another repository than the folder it runs in. */
export const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
] as const;
