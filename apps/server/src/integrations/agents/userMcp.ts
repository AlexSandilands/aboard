import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
  AgentHarness,
  boardServerNames,
  BRAND,
  LOCAL_MCP_NAME,
  RUN_MCP_NAME,
  mcpRuleOf,
  namesOneTool,
  CLOUD_MCP_NAME,
  t3InstanceHarness,
} from "@repo/contracts";
import { claudeOutput } from "./claudeCli.ts";
import {
  boardEntry,
  codexMcpEntries,
  codexServers,
  geminiHome,
  isBoardName,
  mcpConfigPath,
  mcpEntriesOf,
  type McpEntry,
  parseClaudeMcpList,
  sameBoardServer,
} from "./providers.ts";

// The user's own MCP servers, as each CLI keeps them (ADR 0022, docs/features/sail.md#your-own-mcp-servers). The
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

/**
 * The user's entries that would be a second board in a run or session the board starts, which has the board's own
 * server under RUN_MCP_NAME (docs/features/mcp.md#connector-names): the names the board's own entry goes in under
 * (`cortex`, or `cortex-2` where that was taken) and the ones it suggests, wherever they point (another board on this
 * computer, or Cortex), and any entry on the server that started it, whichever of its boards that is for (`/mcp`, or
 * `/b/<id>/mcp`). The run switches them off, so it works on exactly one board.
 */
export function otherBoardNames(entries: readonly McpEntry[], boardUrl: string): string[] {
  const names = entries
    .filter(
      ({ name, url }) =>
        mcpServerKey(name) !== RUN_MCP_NAME &&
        (name === LOCAL_MCP_NAME || isBoardName(name) || (url !== null && sameBoardServer(url, boardUrl))),
    )
    .map(({ name }) => name);
  return [...new Set(names)];
}

const readText = (path: string): Promise<string | null> => readFile(path, "utf8").catch(() => null);

const jsonEntries = (text: string | null): McpEntry[] => {
  try {
    return text === null ? [] : mcpEntriesOf(JSON.parse(text));
  } catch {
    return [];
  }
};

/**
 * Claude Code's entries a run in `cwd` gets: the user's (~/.claude.json, or the one in CLAUDE_CONFIG_DIR, which the run
 * inherits), the ones `claude mcp add` stored for that folder (its `projects` entry) and the folder's own `.mcp.json`.
 */
export async function claudeMcpEntries(userHome: string, cwd: string): Promise<McpEntry[]> {
  const { user, local, project } = await claudeScopes(userHome, cwd);
  return [...user, ...local, ...project];
}

/** The same, by the scope each was added in. */
async function claudeScopes(userHome: string, cwd: string): Promise<Record<"user" | "local" | "project", McpEntry[]>> {
  const text = await readText(mcpConfigPath("claude-code", userHome, process.env));
  let projects: unknown = null;
  try {
    projects = text === null ? null : (JSON.parse(text) as { projects?: unknown }).projects;
  } catch {
    projects = null;
  }
  const local = projects && typeof projects === "object" ? (projects as Record<string, unknown>)[cwd] : null;
  return {
    user: jsonEntries(text),
    local: mcpEntriesOf(local),
    project: jsonEntries(await readText(join(cwd, ".mcp.json"))),
  };
}

/** Codex's entries, from `config.toml` under CODEX_HOME, else ~/.codex. */
export async function codexConfigEntries(userHome: string): Promise<McpEntry[]> {
  const toml = await readText(mcpConfigPath("codex", userHome, process.env));
  return toml === null ? [] : codexMcpEntries(toml);
}

/**
 * The user's other entries for a board in a CLI's config on this computer (otherBoardNames), for a session the runner
 * starts in `cwd` with its own server at `url`: Claude Code's and Codex's; the others aren't started that way.
 */
export async function otherBoardsIn(
  harness: AgentHarness,
  userHome: string,
  cwd: string,
  url: string,
): Promise<string[]> {
  if (harness === "claude-code") return otherBoardNames(await claudeMcpEntries(userHome, cwd), url);
  if (harness === "codex") return otherBoardNames(await codexConfigEntries(userHome), url);
  return [];
}

/** A name for the board that leads to another server in a CLI. */
export interface TakenBoardName {
  name: string;
  harness: AgentHarness;
  /** The folder has that server under the name (Claude Code), and not the user's own config. */
  inProject: boolean;
}

/** What a CLI calls the board: null when it has no entry for it that works. */
export interface BoardServerName {
  name: string | null;
  /**
   * Then, the name that leads to another server instead: the one of the user's own entry for the board, or the one
   * prompts are written with (CLOUD_MCP_NAME), as when the user took out the `cortex-2` that was beside it.
   */
  taken: TakenBoardName | null;
}

/**
 * What a CLI on this computer calls the board (its entry for `url`) in a session of the user's own in `cwd`. In Claude
 * Code a name goes to one server, the folder's own entry over the project's `.mcp.json` over the user's. The project's
 * counts though it only does so once the user approved it there, which isn't read.
 */
export async function boardServerName(
  harness: AgentHarness,
  userHome: string,
  cwd: string,
  url: string,
): Promise<BoardServerName> {
  const nameIn = (entries: readonly McpEntry[]) => {
    const entry = boardEntry(entries, url);
    return entry && !entry.disabled ? entry.name : null;
  };
  if (harness !== "claude-code") {
    const entries =
      harness === "codex"
        ? await codexConfigEntries(userHome)
        : jsonEntries(await readText(mcpConfigPath(harness, userHome, process.env)));
    const name = nameIn(entries);
    // With no entry for the board that is on, whatever is under the name is another server.
    const taken = name === null && entries.some((entry) => entry.name === CLOUD_MCP_NAME && !entry.disabled);
    return { name, taken: taken ? { name: CLOUD_MCP_NAME, harness, inProject: false } : null };
  }
  const { user, local, project } = await claudeScopes(userHome, cwd);
  // Later ones replace the earlier of the same name, and the user's own stay first.
  const used = new Map([...user, ...project, ...local].map((entry) => [entry.name, entry]));
  const name = nameIn([...used.values()]);
  if (name !== null) return { name, taken: null };
  const lost = nameIn([...user, ...project]) ?? (used.has(CLOUD_MCP_NAME) ? CLOUD_MCP_NAME : null);
  if (lost === null) return { name, taken: null };
  return {
    name,
    taken: { name: lost, harness, inProject: [...local, ...project].some((entry) => entry.name === lost) },
  };
}

/**
 * The same for the agent of a T3 Code thread, by the provider instance it runs on; what each CLI here calls it where the
 * instance's name doesn't say which one that is: then a name counts as taken when none has the board and one has another
 * server under it.
 */
export async function threadBoardName(
  instanceId: string,
  userHome: string,
  cwd: string,
  url: string,
): Promise<BoardServerName> {
  const harness = t3InstanceHarness(instanceId);
  if (harness) return boardServerName(harness, userHome, cwd, url);
  const apps = await Promise.all(
    AgentHarness.options.map(async (id) => {
      const { name, taken } = await boardServerName(id, userHome, cwd, url);
      return { label: AGENT_HARNESSES[id].label, names: name ? [name] : [], taken };
    }),
  );
  const has = apps.some((app) => app.names.length > 0);
  if (has) return { name: boardServerNames(apps), taken: null };
  return { name: null, taken: apps.find((app) => app.taken)?.taken ?? null };
}

/** Why a run can't use a server: it isn't set up in the provider that runs them. */
export const notInstalled = (server: string, provider: AgentHarness): string =>
  `The MCP server "${server}" isn't installed in ${AGENT_HARNESSES[provider].label}. Set it up there yourself (${BRAND.name} never installs one), or pick the provider that has it.`;

/** Whether Codex's `config.toml` registers the server `name` as a command (a stdio server). */
export const codexServerIsCommand = (toml: string, name: string): boolean =>
  codexServers(toml)?.some((server) => server.name === name && server.command) ?? false;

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
 * `codex exec` arguments for a run whose tools name the user's own MCP servers (1.2's check, sail.md). Each server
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
