import { AGENT_HARNESSES, BRAND, CLOUD_MCP_NAME, LOCAL_MCP_NAME, RUN_MCP_NAME } from "@repo/contracts";
import { shQuote } from "./terminal.ts";
import { mcpServerKey } from "./agents/userMcp.ts";

// What a CLI session on a connected machine needs (docs/features/agent-sessions.md#on-a-machine): the tmux session it
// runs in, the runner's own MCP endpoint for it, and quoting for the login shell that runs a script there.

/** The tmux session a CLI session runs in on a machine: named for its id, so opening it again finds it. */
export const tmuxSessionName = (id: string): string => `${BRAND.id}-${id.replace(/-/g, "").slice(0, 12)}`;

/**
 * Quotes text so that both a POSIX shell and fish, the login shells ssh may hand a command to, read it back as
 * written: single quotes, with `'` and `\` written outside them, escaped, where both shells agree on what they mean.
 */
export function loginShellQuote(value: string): string {
  return `'${value.replace(/['\\]/g, (c) => `'\\${c}'`)}'`;
}

/** A POSIX sh script run by a login `sh` on the machine, as the one argument ssh passes to the user's shell. */
export const remoteSh = (script: string): string => `sh -lc ${loginShellQuote(script)}`;

/**
 * The runner's own MCP endpoint for a CLI on the machine, as headless runs there get it, since a machine set up only
 * as a runner may have no registration for it: Claude Code's `--mcp-config` and Codex's `-c mcp_servers.<id>.url`,
 * over whatever the user's config says. Copilot CLI is left to the user's config, as its runs are. The value is
 * decoded on the machine from base64, so no double quote has to cross the shells in between; it has no spaces.
 *
 * The user's other entries for a board are switched off, so the session has one (docs/features/mcp.md#connector-names):
 * `hidden`, found in the CLI's config where it is read (otherBoardsIn), and for Claude Code the names the board suggests
 * as well, which a rule takes away harmlessly when there is no such entry. Codex gets only `hidden`: a key for an entry
 * it hasn't got would make one with neither a URL nor a command, which it refuses to load.
 */
export function ownMcpArgs(
  cli: string,
  url: string,
  hidden: readonly string[] = [],
  /**
   * Where the script keeps the token, when the endpoint needs one, so it is never on the command line, which any local
   * process can read: Claude Code reads `claudeConfig` (a shell word naming a file the script wrote, ownMcpConfig) and
   * Codex the variable `env`.
   */
  secret?: { claudeConfig: string; env: string },
): string | null {
  const harness = cliHarness(cli);
  if (!harness) return null;
  const decoded = (value: string) => `$(printf %s ${Buffer.from(value).toString("base64")} | base64 -d)`;
  if (harness === "claude-code") {
    const names = [...new Set([LOCAL_MCP_NAME, CLOUD_MCP_NAME, ...hidden].map(mcpServerKey))];
    const rules = names.filter((name) => name !== RUN_MCP_NAME).map((name) => `mcp__${name}`);
    const config = secret ? secret.claudeConfig : decoded(ownMcpConfig(url, null));
    return `--mcp-config ${config} --disallowedTools ${shQuote(rules.join(","))}`;
  }
  const bearer = secret
    ? ` -c ${shQuote(`mcp_servers.${RUN_MCP_NAME}.bearer_token_env_var=${JSON.stringify(secret.env)}`)}`
    : "";
  const off = hidden.map((name) => ` -c ${shQuote(`mcp_servers.${codexKey(name)}.enabled=false`)}`).join("");
  return `-c mcp_servers.${RUN_MCP_NAME}.url=${decoded(JSON.stringify(url))}${bearer}${off}`;
}

/** Which of the CLIs that take the runner's endpoint this is (ownMcpArgs), by its file name. */
export const cliHarness = (cli: string): "claude-code" | "codex" | undefined =>
  (["claude-code", "codex"] as const).find((h) => AGENT_HARNESSES[h].cli === cli.split(/[\\/]/).pop());

/** Claude Code's `--mcp-config` for the runner's endpoint, with the token as a header when it needs one. */
export const ownMcpConfig = (url: string, token: string | null): string =>
  JSON.stringify({
    mcpServers: {
      [RUN_MCP_NAME]: { type: "http", url, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) },
    },
  });

/** A server's name as a `-c` key path takes it: bare when it can be, else quoted. */
const codexKey = (name: string): string => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));
