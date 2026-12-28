import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
  AgentHarness,
  type AgentModelsStatus,
  type AppSettings,
  boardSwitchedOff,
  CLOUD_MCP_NAME,
  harnessCliSetting,
  PROVIDERS,
  providerOffered,
  ProviderId,
  type ProviderCliStatus,
  type ProviderMcpStatus,
  type ProviderPlaces,
  type ProviderSetting,
  type ProviderStatus,
  type ProvidersStatus,
  providerActive,
  type T3IntegrationStatus,
  t3ProviderStatus,
} from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { harnessHomesFrom, type HarnessHomes } from "../../services/skillSync.ts";
import { shortenHome } from "../../fleet/runner/projectFolders.ts";
import { parse as parseToml } from "smol-toml";
import { claudeOutput, executableVersion, resolveExecutable } from "./claudeCli.ts";
import { type CacheRead, createSharedCache, type SharedCache } from "../staleCache.ts";
import { homeEnvironment } from "../childEnv.ts";
import { messageOf } from "../util.ts";
import type { TerminalHost } from "../terminal.ts";

// The one place the board detects its providers, for Settings → Providers and everything that offers one: whether
// each CLI runs here, whether it has the board's MCP server registered, T3 Code's status, and what the models scan
// found. The MCP entry is found by its URL, not its name: it is the user's to name. Config files are read for server
// names and URLs only; headers and tokens in them are never looked at. See docs/features/agent-sessions.md.

/**
 * How long an answer counts as current; an older one is still served while it is checked again. `claude mcp list`
 * health-checks every server the user has, which can take a while.
 */
const CACHE_MS = 60_000;
/** `claude mcp list` connects to each server; one that hangs shouldn't hold the settings page. */
const MCP_LIST_TIMEOUT_MS = 30_000;
const MCP_GET_TIMEOUT_MS = 15_000;

/** The default port of a URL's scheme, for comparing `http://host` with `http://host:80`. */
const DEFAULT_PORTS: Record<string, string> = {
  "http:": "80",
  "https:": "443",
};

/**
 * Whether two MCP URLs name the same endpoint: `localhost`, `127.0.0.1` and `[::1]` are one host, the port counts, a
 * trailing slash doesn't, and neither do a query or fragment (which may carry a token). Anything that isn't a URL
 * matches nothing.
 */
export function sameMcpUrl(a: string, b: string): boolean {
  const key = (value: string): string | null => {
    let url: URL;
    try {
      url = new URL(value.trim());
    } catch {
      return null;
    }
    const host = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
      ? "loopback"
      : url.hostname.toLowerCase();
    return `${url.protocol}//${host}:${url.port || DEFAULT_PORTS[url.protocol] || ""}${url.pathname.replace(/\/+$/, "")}`;
  };
  const left = key(a);
  return left !== null && left === key(b);
}

/** Where a server's MCP endpoints start: all its boards answer at `/mcp`, and one alone at `/b/<id>/mcp`. */
const serverMcpUrl = (url: string): string => url.trim().replace(/\/b\/[^/?#]+\/mcp(?=\/*(?:[?#]|$))/, "/mcp");

/** Whether two MCP URLs are the same server's, whichever of its boards each is for. */
export const sameBoardServer = (a: string, b: string): boolean => sameMcpUrl(serverMcpUrl(a), serverMcpUrl(b));

export interface McpEntry {
  name: string;
  /** The URL for a remote server; null for one started by a command. */
  url: string | null;
  /** The user switched it off in the CLI's config (Codex's `enabled = false`, Antigravity's `disabled`). */
  disabled?: true;
}

export interface ClaudeMcpListEntry extends McpEntry {
  /** What `claude mcp list` says after the target: "✓ Connected", "✗ Failed to connect", "! Needs authentication". */
  status: string;
  connected: boolean;
}

/**
 * The servers `claude mcp list` prints. Lines read `name: <url or command> (HTTP) - ✓ Connected`; anything that
 * isn't a line like that (the header, a blank line) is skipped.
 */
export function parseClaudeMcpList(stdout: string): ClaudeMcpListEntry[] {
  const entries: ClaudeMcpListEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const split = line.indexOf(": ");
    const dash = line.lastIndexOf(" - ");
    if (split <= 0 || dash <= split) continue;
    const target = line
      .slice(split + 2, dash)
      .replace(/\s*\((?:HTTP|SSE)\)\s*$/i, "")
      .trim();
    const status = line.slice(dash + 3).trim();
    entries.push({
      name: line.slice(0, split).trim(),
      url: /^https?:\/\//i.test(target) ? target : null,
      status: status.replace(/^[^\w]+/, ""),
      connected: /\bConnected$/.test(status),
    });
  }
  return entries;
}

/** The scope `claude mcp get <name>` reports: "user", "local" or "project". Null when it isn't stated. */
export function parseClaudeMcpScope(stdout: string): string | null {
  const word = /^\s*Scope:\s*(\w+)/im.exec(stdout)?.[1]?.toLowerCase();
  return word === "user" || word === "local" || word === "project" ? word : null;
}

/**
 * The servers a JSON MCP config names (`mcpServers`, or `servers` in VS Code's shape) with their URLs. Only names and
 * `url` strings are read; headers, env and the rest, where tokens live, are not touched.
 */
export function mcpEntriesOf(json: unknown): McpEntry[] {
  if (!json || typeof json !== "object") return [];
  const record = json as Record<string, unknown>;
  const servers = record.mcpServers ?? record.servers;
  if (!servers || typeof servers !== "object") return [];
  return Object.entries(servers as Record<string, unknown>).map(([name, value]) => {
    // Antigravity's mcp_config.json names a remote server's URL `serverUrl`.
    const entry =
      value && typeof value === "object" ? (value as { url?: unknown; serverUrl?: unknown; disabled?: unknown }) : null;
    const url = entry ? (typeof entry.url === "string" ? entry.url : entry.serverUrl) : null;
    return {
      name,
      url: typeof url === "string" ? url : null,
      ...(entry?.disabled === true ? { disabled: true as const } : {}),
    };
  });
}

/**
 * Entries `claude mcp add` stored for one project (local scope): `projects[<folder>].mcpServers` of ~/.claude.json.
 * `claude mcp list` only shows them from that folder, which the board can't know.
 */
export function projectMcpEntriesOf(json: unknown): McpEntry[] {
  const projects = json && typeof json === "object" ? (json as { projects?: unknown }).projects : null;
  if (!projects || typeof projects !== "object") return [];
  return Object.values(projects as Record<string, unknown>).flatMap(mcpEntriesOf);
}

/**
 * The servers Codex's `config.toml` names (`mcp_servers`), or null when it isn't valid TOML. Only names, `url` strings,
 * `enabled` and whether there is a `command` are taken from it; `http_headers` and `env`, where tokens live, are not touched.
 */
export function codexServers(toml: string): Array<McpEntry & { command: boolean }> | null {
  let config: Record<string, unknown>;
  try {
    config = parseToml(toml);
  } catch {
    return null;
  }
  const servers = config.mcp_servers;
  if (!servers || typeof servers !== "object") return [];
  return Object.entries(servers).map(([name, value]) => {
    const entry =
      value && typeof value === "object" ? (value as { url?: unknown; command?: unknown; enabled?: unknown }) : {};
    return {
      name,
      url: typeof entry.url === "string" ? entry.url : null,
      command: entry.command !== undefined,
      ...(entry.enabled === false ? { disabled: true as const } : {}),
    };
  });
}

/** The same as entries; none for a config that can't be read. */
export const codexMcpEntries = (toml: string): McpEntry[] =>
  (codexServers(toml) ?? []).map(({ command: _command, ...entry }) => entry);

/** A name nothing in the config has yet, for the board: `cortex`, else `cortex-2` and on. */
export function freeBoardName(entries: readonly McpEntry[]): string {
  const taken = new Set(entries.map((e) => e.name));
  if (!taken.has(CLOUD_MCP_NAME)) return CLOUD_MCP_NAME;
  for (let n = 2; ; n++) if (!taken.has(`${CLOUD_MCP_NAME}-${n}`)) return `${CLOUD_MCP_NAME}-${n}`;
}

/** Whether an entry has a name the board's own goes in under (freeBoardName). */
export const isBoardName = (name: string): boolean =>
  name === CLOUD_MCP_NAME ||
  (name.startsWith(`${CLOUD_MCP_NAME}-`) && /^\d+$/.test(name.slice(CLOUD_MCP_NAME.length + 1)));

/** The servers in a JSON config's text, or null when it isn't JSON. */
const entriesOfText = (text: string): McpEntry[] | null => {
  try {
    return mcpEntriesOf(JSON.parse(text));
  } catch {
    return null;
  }
};

const entriesInFile = (read: (path: string) => string | null, path: string): McpEntry[] => {
  const text = read(path);
  return (text === null ? null : entriesOfText(text)) ?? [];
};

/** The entry for the board: one that is switched on, else one the user switched off. */
export const boardEntry = <T extends McpEntry>(entries: readonly T[], boardUrl: string): T | undefined => {
  const there = entries.filter((entry) => entry.url !== null && sameMcpUrl(entry.url, boardUrl));
  return there.find((entry) => !entry.disabled) ?? there[0];
};

/** ~/.claude.json's entry for the board: the user-scope ones first, then any project's. */
const claudeConfigMatch = (
  read: (path: string) => string | null,
  path: string,
  boardUrl: string,
): { entry: McpEntry; scope: "user" | "local" } | null => {
  const text = read(path);
  let json: unknown;
  try {
    json = text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
  const user = boardEntry(mcpEntriesOf(json), boardUrl);
  if (user) return { entry: user, scope: "user" };
  const local = boardEntry(projectMcpEntriesOf(json), boardUrl);
  return local ? { entry: local, scope: "local" } : null;
};

const NOT_REGISTERED = (detail: string): ProviderMcpStatus => ({
  registered: false,
  connected: null,
  scope: null,
  name: null,
  detail,
});

/** The board is there under `name`, but the user switched it off. */
const switchedOff = (provider: AgentHarness, name: string): ProviderMcpStatus => ({
  ...NOT_REGISTERED(boardSwitchedOff(provider, name)),
  switchedOff: name,
});

/** What the checks run: replaced in tests so no CLI is started and no file is read. */
export interface ProviderProbes {
  /** The CLI's executable on this machine, or null. */
  resolve: (command: string) => string | null;
  version: (exe: string, label: string) => Promise<string>;
  /** `claude mcp <args>`'s stdout; throws when it fails or times out. */
  claudeMcp: (exe: string, args: string[], timeoutMs: number) => Promise<string>;
  readFile: (path: string) => string | null;
  /** The file's modified time, or null when it can't be read. */
  mtime: (path: string) => number | null;
}

const mtimeOf = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Antigravity's own folder: ~/.gemini, with its config, MCP servers and skills under `config/`. Not GEMINI_HOME: agy
 * 1.5.19 wrote `mcp add` to ~/.gemini with it set elsewhere, and T3 Code points it at a private copy of its own.
 */
export const geminiHome = (userHome: string): string => join(userHome, ".gemini");

/** The file each CLI keeps the user's own MCP servers in. */
export function mcpConfigPath(provider: AgentHarness, userHome: string, env: NodeJS.ProcessEnv): string {
  switch (provider) {
    case "claude-code":
      return join(env.CLAUDE_CONFIG_DIR || userHome, ".claude.json");
    case "codex":
      return join(env.CODEX_HOME || join(userHome, ".codex"), "config.toml");
    case "copilot-cli":
      return join(env.COPILOT_HOME || join(userHome, ".copilot"), "mcp-config.json");
    case "antigravity":
      return join(geminiHome(userHome), "config", "mcp_config.json");
  }
}

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** Every check, or only the CLIs (resolved, with their version) and T3 Code: what the board's menus need, quickly. */
export type ProviderParts = "all" | "cli";

export interface ProvidersService {
  /**
   * Every provider as detected here. The checks are reused for a minute; after that the old answer is returned at once
   * while they run again, and `refresh` waits for new ones. `parts: "cli"` leaves out the MCP checks and model scans,
   * which can take many seconds.
   */
  status(refresh?: boolean, parts?: ProviderParts): Promise<ProvidersStatus>;
  /** Every provider, never from an expired answer: for deciding something rather than showing it. */
  current(): Promise<ProvidersStatus>;
  /**
   * On an install upgraded to opt-in providers, adds those detection finds in use (the MCP server registered, or a
   * hand-off entry the menus showed), once. Resolves to the ids it added.
   */
  seedFromDetection(): Promise<ProviderId[]>;
  /** Hears of no more changes: the board's store closes, and the checks may be the machine's. */
  close(): void;
}

/**
 * The last checks of the CLIs and of everything but T3 Code, by the settings they depend on. The stores of one runner
 * share them: `claude mcp list` alone starts every MCP server the user has.
 */
export interface ProviderChecks {
  cli: SharedCache<{ checkedAt: string; cli: Record<AgentHarness, ProviderCliStatus> }>;
  full: SharedCache<{ checkedAt: string; providers: ProviderStatus[] }>;
  /** Each binary's version that is asked once (see `versionOf`). */
  onceVersions: Map<string, Promise<string>>;
}

export function createProviderChecks(now: () => number = Date.now): ProviderChecks {
  const options = () => ({ ttlMs: CACHE_MS, now });
  return { cli: createSharedCache(options), full: createSharedCache(options), onceVersions: new Map() };
}

export function createProviders(deps: {
  services: () => Pick<Services, "settings">;
  /** The board's MCP endpoint as agents reach it. */
  mcpUrl: () => string;
  host: () => TerminalHost;
  userHome: string;
  t3Status: () => T3IntegrationStatus;
  /** A full T3 Code check (discovery, then a live poll), for a re-check: `t3Status` alone is the last result. */
  t3Refresh?: () => Promise<unknown>;
  /** A harness's models scan (agentModels.ts), which keeps its own longer cache. Never answers with an expired one. */
  models?: (harness: AgentHarness, refresh: boolean) => Promise<AgentModelsStatus>;
  /** Where each app's global `skills/` folder is, on a computer that has them. */
  harnessHomes?: HarnessHomes;
  /** A check run behind a served answer found something else. */
  onChange?: () => void;
  probes?: Partial<ProviderProbes>;
  now?: () => number;
  /** Shared with the machine's other stores, on a runner; this one's own unless set. */
  checks?: ProviderChecks;
}): ProvidersService {
  const now = deps.now ?? Date.now;
  const { cli: cliCache, full: fullCache, onceVersions } = deps.checks ?? createProviderChecks(now);
  const unfollow = deps.onChange ? [cliCache.onChange(deps.onChange), fullCache.onChange(deps.onChange)] : [];
  const probes: ProviderProbes = {
    resolve: (command) => {
      const h = deps.host();
      return resolveExecutable(command, h.env, h.platform);
    },
    version: executableVersion,
    claudeMcp: (exe, args, timeoutMs) =>
      claudeOutput(exe, args, { timeoutMs, cwd: deps.userHome, env: homeEnvironment(deps.userHome) }),
    readFile: readText,
    mtime: mtimeOf,
    ...deps.probes,
  };

  const configPath = (provider: AgentHarness) =>
    mcpConfigPath(provider, deps.userHome, homeEnvironment(deps.userHome, deps.host().env));

  // agy is a PyInstaller bundle that unpacks a whole runtime on each start, so its `--version` is asked once per
  // binary (path and modified time) and again only on a re-check, not on every status refresh.
  const versionOf = (harness: AgentHarness, path: string, refresh: boolean): Promise<string> => {
    const label = AGENT_HARNESSES[harness].label;
    const mtime = harness === "antigravity" ? probes.mtime(path) : null;
    if (mtime === null) return probes.version(path, label);
    const key = `${path}\0${mtime}`;
    const hit = onceVersions.get(key);
    if (hit && !refresh) return hit;
    const asked = probes.version(path, label);
    // Its older builds only: the machine's other boards may have another agy.
    for (const other of onceVersions.keys()) if (other.startsWith(`${path}\0`)) onceVersions.delete(other);
    onceVersions.set(key, asked);
    asked.catch(() => onceVersions.delete(key));
    return asked;
  };

  const cliOf = async (
    harness: AgentHarness,
    configured: string | null,
    refresh: boolean,
  ): Promise<ProviderCliStatus> => {
    const command = configured ?? AGENT_HARNESSES[harness].cli;
    const path = probes.resolve(command);
    const base = { found: false, path, version: null, error: null };
    if (!path) {
      return {
        ...base,
        error: configured ? `Not found at ${configured}` : `${command} isn't on PATH`,
      };
    }
    try {
      return { ...base, found: true, version: await versionOf(harness, path, refresh) };
    } catch (error) {
      return { ...base, error: messageOf(error).slice(0, 200) };
    }
  };

  /** Claude Code's, with a name free in its user config, where `mcp add --scope user` puts the board. */
  const claudeMcp = async (exe: string | null, boardUrl: string): Promise<ProviderMcpStatus> => {
    const status = await claudeEntry(exe, boardUrl);
    const text = probes.readFile(configPath("claude-code"));
    const entries = text === null || !text.trim() ? [] : entriesOfText(text);
    return entries ? { ...status, freeName: freeBoardName(entries) } : status;
  };

  const claudeEntry = async (exe: string | null, boardUrl: string): Promise<ProviderMcpStatus> => {
    // The CLI knows every scope and whether the server answers. When it can't be asked (missing, or too slow with a
    // server that hangs), the user-scope config file still says whether the entry exists.
    let askError: string | null = exe ? null : "Claude Code isn't available to ask";
    if (exe) {
      try {
        const listed = parseClaudeMcpList(await probes.claudeMcp(exe, ["mcp", "list"], MCP_LIST_TIMEOUT_MS));
        const found = boardEntry(listed, boardUrl);
        const stored = claudeConfigMatch(probes.readFile, configPath("claude-code"), boardUrl);
        if (!found) {
          // Added with `claude mcp add` in a project folder (local scope), it is only listed from there.
          return stored
            ? {
                registered: true,
                connected: null,
                scope: stored.scope,
                name: stored.entry.name,
                detail: "Registered for one project only: add it with --scope user to use it everywhere",
              }
            : NOT_REGISTERED(`No Claude Code MCP server points at the board (${listed.length} registered)`);
        }
        // One in the user config is there in every folder, whichever other entry for the board is listed beside it.
        if (stored?.scope === "user") {
          const listing = listed.find((e) => e.name === stored.entry.name && e.url === stored.entry.url) ?? found;
          return {
            registered: true,
            connected: listing.connected,
            scope: "user",
            name: stored.entry.name,
            detail: listing.status,
          };
        }
        const scope = await probes
          .claudeMcp(exe, ["mcp", "get", found.name], MCP_GET_TIMEOUT_MS)
          .then(parseClaudeMcpScope)
          .catch(() => null);
        // Where the CLI doesn't say: listed from the home folder, it may be that folder's own.
        const homeEntries = entriesInFile(probes.readFile, join(deps.userHome, ".mcp.json"));
        const project = homeEntries.some((e) => e.name === found.name) ? "project" : null;
        return {
          registered: true,
          connected: found.connected,
          scope: scope ?? project ?? stored?.scope ?? null,
          name: found.name,
          detail: found.status,
        };
      } catch (error) {
        askError = `claude mcp list failed: ${messageOf(error).slice(0, 120)}`;
      }
    }
    const stored = claudeConfigMatch(probes.readFile, configPath("claude-code"), boardUrl);
    return stored
      ? {
          registered: true,
          connected: null,
          scope: stored.scope,
          name: stored.entry.name,
          detail: `${askError}; found in the user config`,
        }
      : NOT_REGISTERED(`${askError}; not in the user config either`);
  };

  const copilotMcp = (boardUrl: string): ProviderMcpStatus => {
    const path = configPath("copilot-cli");
    if (probes.readFile(path) === null) return NOT_REGISTERED("No MCP config for Copilot CLI yet");
    const found = boardEntry(entriesInFile(probes.readFile, path), boardUrl);
    return found
      ? {
          registered: true,
          connected: null,
          scope: "user",
          name: found.name,
          detail: "In Copilot CLI's MCP config",
        }
      : NOT_REGISTERED("No MCP server in Copilot CLI's config points at the board");
  };

  const codexMcp = (boardUrl: string): ProviderMcpStatus => {
    const text = probes.readFile(configPath("codex"));
    if (text === null) return { ...NOT_REGISTERED("No Codex config yet"), freeName: CLOUD_MCP_NAME };
    const entries = codexServers(text);
    if (!entries) return NOT_REGISTERED("Codex's config.toml isn't valid TOML");
    const found = boardEntry(entries, boardUrl);
    const name = { freeName: freeBoardName(entries) };
    if (found?.disabled) return { ...switchedOff("codex", found.name), ...name };
    return found
      ? {
          registered: true,
          connected: null,
          scope: "user",
          name: found.name,
          detail: "In Codex's config.toml",
          ...name,
        }
      : { ...NOT_REGISTERED("No MCP server in Codex's config.toml points at the board"), ...name };
  };

  /**
   * Antigravity's MCP servers, from `config/mcp_config.json` under its home: read only, as the board never writes agy's
   * config. An empty or missing file is no servers yet (agy creates it empty).
   */
  const antigravityMcp = (boardUrl: string): ProviderMcpStatus => {
    const path = configPath("antigravity");
    const text = probes.readFile(path);
    if (text === null || !text.trim()) {
      return { ...NOT_REGISTERED("No MCP servers set up for Antigravity yet"), freeName: CLOUD_MCP_NAME };
    }
    const entries = entriesOfText(text);
    if (!entries) return NOT_REGISTERED("Antigravity's mcp_config.json isn't valid JSON");
    const found = boardEntry(entries, boardUrl);
    const name = { freeName: freeBoardName(entries) };
    if (found?.disabled) return { ...switchedOff("antigravity", found.name), ...name };
    return found
      ? {
          registered: true,
          connected: null,
          scope: "user",
          name: found.name,
          detail: "In Antigravity's mcp_config.json",
          ...name,
        }
      : { ...NOT_REGISTERED("No MCP server in Antigravity's mcp_config.json points at the board"), ...name };
  };

  /** Where connecting it writes, when that isn't where it is by default. */
  const movedTo = (harness: AgentHarness): ProviderPlaces | null => {
    const { writes, skill } = PROVIDERS[harness];
    const homes = deps.harnessHomes ?? harnessHomesFrom({}, deps.userHome);
    const own = {
      config: shortenHome(configPath(harness), deps.userHome),
      skills: skill ? shortenHome(join(homes[skill], "skills"), deps.userHome) : "",
    };
    return own.config === writes?.config && own.skills === writes.skills ? null : own;
  };

  const modelsOf = async (
    settings: AppSettings,
    harness: AgentHarness,
    refresh: boolean,
  ): Promise<ProviderStatus["models"]> => {
    // Scanning starts the CLI (Claude Code runs its hooks first), so only for providers the user added.
    if (!deps.models || !PROVIDERS[harness].scansModels || !providerActive(settings, harness)) return null;
    try {
      const scan = await deps.models(harness, refresh);
      return { count: scan.models.length, scannedAt: scan.scannedAt, error: scan.error };
    } catch (error) {
      return { count: 0, scannedAt: null, error: messageOf(error).slice(0, 200) };
    }
  };

  /** Each CLI resolved and its `--version`: quick, so the menus wait on nothing else. Keyed by the configured paths. */
  const clis = (settings: AppSettings, read: CacheRead) => {
    const paths = AgentHarness.options.map((harness) => harnessCliSetting(settings, harness));
    const key = JSON.stringify(paths);
    return cliCache.read(key, key, read, async () => {
      const checkedAt = new Date(now()).toISOString();
      const found = await Promise.all(
        AgentHarness.options.map((harness, i) => cliOf(harness, paths[i] ?? null, read === "refresh")),
      );
      const cli = Object.fromEntries(AgentHarness.options.map((harness, i) => [harness, found[i]!])) as Record<
        AgentHarness,
        ProviderCliStatus
      >;
      return { checkedAt, cli };
    });
  };

  /** Everything but T3 Code, whose status is live and cheap, so it is never cached. */
  const compute = async (settings: AppSettings, boardUrl: string, refresh: boolean): Promise<ProviderStatus[]> => {
    const [{ cli }, claudeModels, copilotModels, antigravityModels] = await Promise.all([
      // Not an expired answer: this one is about to be kept as current.
      clis(settings, refresh ? "refresh" : "current"),
      modelsOf(settings, "claude-code", refresh),
      modelsOf(settings, "copilot-cli", refresh),
      modelsOf(settings, "antigravity", refresh),
    ]);
    const claudeCli = cli["claude-code"];
    const found: ProviderStatus[] = [
      {
        id: "claude-code",
        cli: claudeCli,
        mcp: await claudeMcp(claudeCli.found ? claudeCli.path : null, boardUrl),
        t3: null,
        models: claudeModels,
      },
      { id: "codex", cli: cli.codex, mcp: codexMcp(boardUrl), t3: null, models: null },
      { id: "copilot-cli", cli: cli["copilot-cli"], mcp: copilotMcp(boardUrl), t3: null, models: copilotModels },
      {
        id: "antigravity",
        cli: cli.antigravity,
        mcp: antigravityMcp(boardUrl),
        t3: null,
        models: antigravityModels,
      },
    ];
    return found.map((status) => ({ ...status, movedTo: movedTo(status.id as AgentHarness) }));
  };

  const detect = async (
    read: CacheRead,
    parts: ProviderParts,
  ): Promise<{ checkedAt: string; providers: ProviderStatus[] }> => {
    const settings = deps.services().settings.get();
    if (parts === "cli") {
      const { checkedAt, cli } = await clis(settings, read);
      const providers = AgentHarness.options.map((harness) => ({
        id: harness,
        cli: cli[harness],
        mcp: null,
        t3: null,
        models: null,
      }));
      return { checkedAt, providers };
    }
    const boardUrl = deps.mcpUrl();
    // A new CLI path, or a provider added or switched (which decides whether its models are scanned), asks again.
    // Every path, those of providers switched off too: the report has their CLIs, and boards may differ in them.
    const paths = AgentHarness.options.map((harness) => harnessCliSetting(settings, harness));
    const key = JSON.stringify([settings.providers.filter((p) => p.enabled), paths, boardUrl]);
    return fullCache.read(key, key, read, async () => {
      const checkedAt = new Date(now()).toISOString();
      return { checkedAt, providers: await compute(settings, boardUrl, read === "refresh") };
    });
  };

  const report = async (read: CacheRead, parts: ProviderParts): Promise<ProvidersStatus> => {
    const refresh = read === "refresh";
    // Alongside the CLI checks, so a re-check waits for the slower of the two. A failed T3 check keeps the last status.
    const [{ checkedAt, providers: detected }] = await Promise.all([
      detect(read, parts),
      refresh ? Promise.resolve(deps.t3Refresh?.()).catch(() => undefined) : undefined,
    ]);
    const t3: ProviderStatus = {
      id: "t3-code",
      cli: null,
      mcp: null,
      t3: t3ProviderStatus(deps.t3Status(), deps.services().settings.get().t3TokenSet),
      models: null,
    };
    const byId = new Map([t3, ...detected].map((p) => [p.id, p]));
    return {
      mcpUrl: deps.mcpUrl(),
      checkedAt,
      providers: ProviderId.options.map((id) => byId.get(id)!),
    };
  };

  const status = (refresh = false, parts: ProviderParts = "all") => report(refresh ? "refresh" : "stale", parts);

  return {
    status,
    current: () => report("current", "all"),
    close() {
      for (const stop of unfollow) stop();
    },
    async seedFromDetection() {
      if (!deps.services().settings.providersSeedPending()) return [];
      const found = await status(true);
      const settings = deps.services().settings.get();
      const added = found.providers.flatMap((provider) => {
        if (!providerOffered(provider.id) || settings.providers.some((p) => p.id === provider.id)) return [];
        const handoff = PROVIDERS[provider.id].handoff;
        // What the hand-off menus offered before providers were opt-in: the entry on, and the CLI or T3 there. They
        // had no Codex entry then.
        const offered =
          handoff !== null &&
          handoff !== "codex" &&
          settings.handoffMenus[handoff] &&
          (provider.cli?.found || (provider.t3?.detected && provider.t3.tokenSet));
        return provider.mcp?.registered || offered ? [provider.id] : [];
      });
      if (added.length > 0) {
        const next: ProviderSetting[] = [
          ...settings.providers,
          ...added.map((id) => ({ id, enabled: true, cliPath: null })),
        ];
        deps.services().settings.update({ providers: next });
      }
      deps.services().settings.clearProvidersSeed();
      return added;
    },
  };
}
