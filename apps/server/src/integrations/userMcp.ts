import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_HARNESSES, type AgentHarness, BRAND, mcpRuleOf, namesOneTool } from "@repo/contracts";
import { claudeOutput } from "./claudeCli.ts";
import { geminiHome, parseClaudeMcpList } from "./providers.ts";

// The user's own MCP servers, as each CLI keeps them (ADR 0022, docs/features/autopilot.md#your-own-mcp-servers). The
// user sets a server up by hand in the CLI they want it in; the board only reads each CLI's own list, to say when a
// server a ticket system or automation names isn't there, and to hand a run the servers it needs. It never writes one.

const MCP_LIST_TIMEOUT_MS = 60_000;

/** A server's name as a tool rule names it: Claude Code turns anything but letters, digits, `_` and `-` into `_`. */
export const mcpServerKey = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_");

/** Antigravity's MCP config: `config/mcp_config.json` under its home folder (geminiHome). */
export const antigravityMcpConfigPath = (userHome: string): string =>
  join(geminiHome(userHome), "config", "mcp_config.json");

type AgyEntry = {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  serverUrl?: unknown;
  url?: unknown;
  headers?: unknown;
  disabled?: unknown;
};

/** Antigravity's servers by name, as its `mcp_config.json` has them; null when it can't be read. Never written. */
async function antigravityEntries(userHome: string): Promise<Record<string, AgyEntry> | null> {
  try {
    const json = JSON.parse(await readFile(antigravityMcpConfigPath(userHome), "utf8")) as { mcpServers?: unknown };
    const servers = json.mcpServers;
    return servers && typeof servers === "object" ? (servers as Record<string, AgyEntry>) : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return null;
  }
}

const pairs = (value: unknown): Array<{ name: string; value: string }> =>
  value && typeof value === "object"
    ? Object.entries(value as Record<string, unknown>).flatMap(([name, v]) =>
        typeof v === "string" ? [{ name, value: v }] : [],
      )
    : [];

/** One agy config entry as ACP's `McpServer` (`session/new`): stdio with its env, or http with its headers. */
export function acpServerOf(name: string, entry: AgyEntry): Record<string, unknown> | null {
  const url = typeof entry.serverUrl === "string" ? entry.serverUrl : typeof entry.url === "string" ? entry.url : null;
  if (url) return { type: "http", name, url, headers: pairs(entry.headers) };
  if (typeof entry.command !== "string" || !entry.command) return null;
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  return { name, command: entry.command, args, env: pairs(entry.env) };
}

/**
 * The entries of the named servers from the user's agy config, as `session/new` takes them, each under the name its
 * rules use (so the policy's `mcp_<server>_<tool>` names match). Throws for one that isn't there or is switched off.
 */
export async function antigravityAcpServers(
  userHome: string,
  servers: readonly string[],
): Promise<Array<Record<string, unknown>>> {
  const entries = await antigravityEntries(userHome);
  if (entries === null) throw new Error(`Antigravity's ${antigravityMcpConfigPath(userHome)} can't be read`);
  return servers.map((server) => {
    const found = Object.entries(entries).find(([name]) => mcpServerKey(name) === server);
    if (!found || found[1]?.disabled === true) throw new Error(notInstalled(server, "antigravity"));
    const acp = acpServerOf(server, found[1]);
    if (!acp) throw new Error(`The MCP server "${server}" in Antigravity's mcp_config.json has no command or URL`);
    return acp;
  });
}

/** Why a run can't use a server: it isn't set up in the provider that runs them. */
export const notInstalled = (server: string, provider: AgentHarness): string =>
  `The MCP server "${server}" isn't installed in ${AGENT_HARNESSES[provider].label}. Set it up there yourself (${BRAND.name} never installs one), or choose the provider that has it in Settings → Agents → Providers.`;

/**
 * Whether Codex's `config.toml` registers the server `name` as a command (a stdio server): a `[mcp_servers.<name>]`
 * table with a `command` key. A line-based read like codexMcpEntries, so headers and env, where tokens live, are
 * never looked at.
 */
export function codexServerIsCommand(toml: string, name: string): boolean {
  let inTable = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      const header = /^\[\s*mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*\]$/.exec(line);
      inTable = header !== null && (header[1] ?? header[2]) === name;
    } else if (inTable && /^command\s*=/.test(line)) return true;
  }
  return false;
}

/** The servers `codex mcp list --json` reports switched on, or null when its output isn't the list it should be. */
export function parseCodexMcpList(stdout: string): string[] | null {
  try {
    const list = JSON.parse(stdout) as unknown;
    return Array.isArray(list)
      ? list.flatMap((s: { name?: unknown; enabled?: unknown }) =>
          typeof s?.name === "string" && s.enabled !== false ? [s.name] : [],
        )
      : null;
  } catch {
    return null;
  }
}

/**
 * The MCP servers in one provider's CLI, by the names tool rules use, or null when the list can't be read: Claude
 * Code's that `claude mcp list` shows (from `cwd`), Codex's that `codex mcp list --json` shows on, Antigravity's that
 * its mcp_config.json has on. The board's own is among them where the user registered it.
 */
export async function listUserMcpServers(
  provider: AgentHarness,
  opts: { cli: string | null; cwd: string; userHome: string },
): Promise<string[] | null> {
  try {
    let names: string[];
    if (provider === "claude-code") {
      names = parseClaudeMcpList(
        await claudeOutput(opts.cli, ["mcp", "list"], { timeoutMs: MCP_LIST_TIMEOUT_MS, cwd: opts.cwd }),
      ).map((entry) => entry.name);
    } else if (provider === "codex") {
      const listed = parseCodexMcpList(
        await claudeOutput(opts.cli, ["mcp", "list", "--json"], {
          timeoutMs: MCP_LIST_TIMEOUT_MS,
          cwd: opts.cwd,
          command: "codex",
          label: "Codex",
        }),
      );
      // Output it can't read says nothing: an unreadable list refuses nothing.
      if (listed === null) return null;
      names = listed;
    } else if (provider === "antigravity") {
      const entries = await antigravityEntries(opts.userHome);
      if (entries === null) return null;
      names = Object.entries(entries).flatMap(([name, entry]) => (entry?.disabled === true ? [] : [name]));
    } else return null;
    return [...new Set(names.map(mcpServerKey))];
  } catch {
    return null;
  }
}

/**
 * `codex exec` arguments for a run whose tools name the user's own MCP servers (1.2's check, autopilot.md). Each server
 * whose rules all name one tool gets just those tools enabled (`enabled_tools`, exact names only) and approved; one
 * named whole, or by a pattern, gets all its tools approved on an edit run and none on a read-only one, where Codex
 * then calls only the tools the server marks read-only. A read-only run also switches off every other server of
 * theirs, since it keeps their config.
 */
export function codexUserMcpArgs(
  rules: readonly string[],
  opts: { readOnly: boolean; otherServers: readonly string[] },
): string[] {
  const byServer = new Map<string, Array<string | null>>();
  for (const rule of rules) {
    const parts = mcpRuleOf(rule);
    if (!parts || parts.server === BRAND.id) continue;
    byServer.set(parts.server, [...(byServer.get(parts.server) ?? []), namesOneTool(parts) ? parts.tool : null]);
  }
  const args: string[] = [];
  for (const [server, tools] of byServer) {
    const key = `mcp_servers.${server}`;
    const exact = tools.filter((t): t is string => t !== null);
    if (exact.length === tools.length) {
      if (opts.readOnly) args.push("-c", `${key}.enabled_tools=${JSON.stringify(exact)}`);
      for (const tool of exact) args.push("-c", `${key}.tools.${tool}.approval_mode="approve"`);
    } else if (!opts.readOnly) args.push("-c", `${key}.default_tools_approval_mode="approve"`);
  }
  if (opts.readOnly) {
    for (const other of opts.otherServers) {
      if (!byServer.has(other) && /^[A-Za-z0-9_-]+$/.test(other)) args.push("-c", `mcp_servers.${other}.enabled=false`);
    }
  }
  return args;
}
