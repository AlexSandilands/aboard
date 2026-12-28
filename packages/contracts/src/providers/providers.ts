import { z } from "zod";
import type { AgentHarness } from "./agentSessions.ts";
import type { HandoffTarget, T3IntegrationStatus } from "../schemas.ts";
import type { SkillSyncHarness } from "../skillSync.ts";

// The providers the board works with: T3 Code and the CLI harnesses it starts. A provider is opt-in: the user adds it
// in Settings → Providers, and one that isn't added shows nowhere else. Detection (CLI, MCP, T3, models) has one
// source, `GET /api/providers`. See docs/features/agent-sessions.md and ADR 0011.

export const ProviderId = z.enum(["t3-code", "claude-code", "codex", "copilot-cli", "antigravity"]);
export type ProviderId = z.infer<typeof ProviderId>;

export interface McpSetup {
  /** A command to run, or lines to add to `file`. */
  kind: "command" | "lines";
  text: string;
  /** The config file the lines go in. */
  file?: string;
  /** What to run first when the app has a server of this name already, for one that won't replace it. */
  removeFirst?: string;
}

/** The file an agent app keeps its MCP servers in and the folder of its skills, the home folder written `~`. */
export const ProviderPlaces = z.object({ config: z.string(), skills: z.string() });
export type ProviderPlaces = z.infer<typeof ProviderPlaces>;

export interface ProviderInfo {
  label: string;
  /** What it is, for the Add provider dialog. */
  blurb: string;
  /** Where to get it. */
  page: string;
  /**
   * What connecting it to the board writes to, where nothing says otherwise: the file of its MCP servers and the folder of
   * its skills. A machine that keeps them elsewhere says so (`ProviderStatus.movedTo`). Null for T3 Code.
   */
  writes: ProviderPlaces | null;
  /** The CLI's name on PATH; null for T3 Code, which the board reaches over HTTP. */
  cli: string | null;
  /** The harness its sessions are, for the CLI providers. */
  harness: AgentHarness | null;
  /** The hand-off menu entry it offers, if any. */
  handoff: HandoffTarget | null;
  /**
   * Its CLI's own arguments for adding a remote MCP server for every project of the user, and for taking it out again;
   * null for T3 Code, whose threads use the access of the agent they run. Run as a list, never through a shell.
   */
  mcpArgs: { add: (name: string, url: string) => string[]; remove: (name: string) => string[] } | null;
  /**
   * How it is given a board in the cloud's MCP server, with the credential the board made for it. Null for T3 Code, whose
   * agents are the other apps here, and for one that isn't offered (ADR 0022). Each was tried against a real server.
   */
  mcpWithCredential: ((name: string, url: string, token: string) => McpSetup) | null;
  /** Whether the board can tell its MCP registration from its config. */
  detectsMcp: boolean;
  /** Whether the board can install its skill (skillSync's harness name), or null. */
  skill: SkillSyncHarness | null;
  /** Whether it lists its models for the model pickers. */
  scansModels: boolean;
  /**
   * Whether the board offers it: false hides it from the Add provider dialog, the Providers list and every list of
   * harnesses, and reads a stored entry as off (ADR 0022). Its sessions, usage and CLI check stay, so a link made by
   * hand still opens.
   */
  offered: boolean;
}

const CODEX_CONFIG = "~/.codex/config.toml";

/** Every provider, in the order the list and the Add dialog show them. */
export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  "t3-code": {
    label: "T3 Code",
    blurb: "Thread links, live thread status, and starting tasks in T3 threads.",
    page: "https://t3.codes",
    writes: null,
    cli: null,
    harness: null,
    handoff: "t3-code",
    mcpArgs: null,
    mcpWithCredential: null,
    detectsMcp: false,
    skill: null,
    scansModels: false,
    offered: true,
  },
  "claude-code": {
    label: "Claude Code",
    blurb: "New sessions from a task, the board reviewer, issue import and headless Sail runs.",
    page: "https://claude.com/product/claude-code",
    writes: { config: "~/.claude.json", skills: "~/.claude/skills" },
    cli: "claude",
    harness: "claude-code",
    handoff: "claude-code",
    mcpArgs: {
      add: (name, url) => ["mcp", "add", "--scope", "user", "--transport", "http", name, url],
      remove: (name) => ["mcp", "remove", "--scope", "user", name],
    },
    mcpWithCredential: (name, url, token) => ({
      kind: "command",
      // The name and address come first: `--header` takes every argument after it.
      text: `claude mcp add --scope user --transport http ${name} ${url} --header "Authorization: Bearer ${token}"`,
      removeFirst: `claude mcp remove --scope user ${name}`,
    }),
    detectsMcp: true,
    skill: "claude",
    scansModels: true,
    offered: true,
  },
  codex: {
    label: "Codex",
    blurb: "New Codex sessions from a task, headless Sail runs on a Codex model, and reopening Codex sessions.",
    page: "https://github.com/openai/codex",
    writes: { config: CODEX_CONFIG, skills: "~/.codex/skills" },
    cli: "codex",
    harness: "codex",
    handoff: "codex",
    mcpArgs: { add: (name, url) => ["mcp", "add", name, "--url", url], remove: (name) => ["mcp", "remove", name] },
    // `codex mcp add` takes only the name of an environment variable to read a token from, which then has to be set
    // wherever Codex is started from.
    mcpWithCredential: (name, url, token) => ({
      kind: "lines",
      file: CODEX_CONFIG,
      text: `[mcp_servers.${name}]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${token}" }`,
    }),
    detectsMcp: true,
    skill: "codex",
    scansModels: true,
    offered: true,
  },
  "copilot-cli": {
    label: "GitHub Copilot",
    blurb: "New Copilot CLI sessions from a task, and the MCP server in VS Code.",
    page: "https://github.com/github/copilot-cli",
    writes: { config: "~/.copilot/mcp-config.json", skills: "~/.copilot/skills" },
    cli: "copilot",
    harness: "copilot-cli",
    handoff: "copilot-cli",
    mcpArgs: {
      add: (name, url) => ["mcp", "add", "--transport", "http", name, url],
      remove: (name) => ["mcp", "remove", name],
    },
    mcpWithCredential: null,
    detectsMcp: true,
    skill: "copilot",
    scansModels: true,
    // Never tested end to end, and it can't return structured output or run isolated read-only (ADR 0022).
    offered: false,
  },
  antigravity: {
    label: "Antigravity",
    blurb: "Antigravity's agy CLI: headless Sail runs on an Antigravity model, the board's skills and its MCP server.",
    page: "https://antigravity.google/download",
    writes: { config: "~/.gemini/config/mcp_config.json", skills: "~/.gemini/config/skills" },
    cli: "agy",
    harness: "antigravity",
    handoff: "antigravity",
    mcpArgs: {
      add: (name, url) => ["mcp", "add", "--type", "http", name, url],
      remove: (name) => ["mcp", "remove", name],
    },
    mcpWithCredential: (name, url, token) => ({
      kind: "command",
      // agy refuses a flag after the name.
      text: `agy mcp add --type http --header "Authorization: Bearer ${token}" ${name} ${url}`,
    }),
    detectsMcp: true,
    skill: "antigravity",
    scansModels: true,
    offered: true,
  },
};

/** The command that adds the board's MCP server to a provider by hand; null for one with no MCP config of its own. */
export const mcpCommand = (id: ProviderId, name: string, url: string): string | null => {
  const { cli, mcpArgs } = PROVIDERS[id];
  return cli && mcpArgs ? [cli, ...mcpArgs.add(name, url)].join(" ") : null;
};

/** The provider a harness's sessions belong to: each CLI harness is its own provider. */
export const providerOfHarness = (harness: AgentHarness): ProviderId => harness;

/** Each agent app the board's skills go in, by its provider's name. */
export const SKILL_HARNESS_LABELS = Object.fromEntries(
  Object.values(PROVIDERS).flatMap(({ skill, label }) => (skill ? [[skill, label]] : [])),
) as Record<SkillSyncHarness, string>;

/** Whether the board offers the provider (`ProviderInfo.offered`). */
export const providerOffered = (id: ProviderId): boolean => PROVIDERS[id].offered;

/** The providers a registry offers, in its order. */
export const offeredProvidersOf = (registry: Record<ProviderId, ProviderInfo>): ProviderId[] =>
  ProviderId.options.filter((id) => registry[id].offered);

/** The harnesses of the providers a registry offers. */
export const offeredHarnessesOf = (registry: Record<ProviderId, ProviderInfo>): AgentHarness[] =>
  offeredProvidersOf(registry).flatMap((id) => {
    const harness = registry[id].harness;
    return harness ? [harness] : [];
  });

/** The providers the board offers, in the registry's order: what the Providers page lists. */
export const OFFERED_PROVIDERS: readonly ProviderId[] = offeredProvidersOf(PROVIDERS);

/**
 * The harnesses of the providers the board offers: what every list of harnesses enumerates. `AgentHarness` itself
 * keeps every harness, so an existing session link or usage row of a hidden one still parses.
 */
export const OFFERED_HARNESSES: readonly AgentHarness[] = offeredHarnessesOf(PROVIDERS);

/** A provider the user added: whether it is on, and the CLI path the board runs (null looks its name up on PATH). */
export const ProviderSetting = z.object({
  id: ProviderId,
  enabled: z.boolean(),
  cliPath: z.string().trim().nullable().optional(),
});
export type ProviderSetting = z.infer<typeof ProviderSetting>;

/** The added providers, in the order they were first switched on, which nothing goes by. One entry per provider. */
export const ProviderSettings = z
  .array(ProviderSetting)
  .refine((list) => new Set(list.map((p) => p.id)).size === list.length, "A provider is listed twice");
export type ProviderSettings = z.infer<typeof ProviderSettings>;

type WithProviders = { providers: readonly ProviderSetting[] };

/** The provider's entry, when it was added. */
export const providerSetting = (settings: WithProviders, id: ProviderId): ProviderSetting | undefined =>
  settings.providers.find((p) => p.id === id);

/** Added, switched on and offered: what the menus, dialogs and pickers offer. */
export const providerActive = (settings: WithProviders | undefined, id: ProviderId): boolean =>
  providerOffered(id) && (settings?.providers.some((p) => p.id === id && p.enabled) ?? false);

/**
 * The providers switched on, in the Providers page's order: what "the first one on" means wherever a provider is picked
 * by itself. Not the stored order, which is when each was first switched on and shows nowhere. One the board doesn't offer is
 * among them.
 */
export const providersOn = (settings: { providers: ReadonlyArray<{ id: string; enabled: boolean }> }): ProviderId[] =>
  ProviderId.options.filter((id) => settings.providers.some((p) => p.id === id && p.enabled));

/** The CLI path set for a harness in Settings → Providers, or null to look its name up on PATH. */
export const harnessCliSetting = (settings: WithProviders, harness: AgentHarness): string | null =>
  providerSetting(settings, providerOfHarness(harness))?.cliPath?.trim() || null;

export const ProviderCliStatus = z.object({
  /** The executable was found and `--version` ran. */
  found: z.boolean(),
  path: z.string().nullable(),
  version: z.string().nullable(),
  /** Why it isn't usable, when it isn't. */
  error: z.string().nullable(),
});
export type ProviderCliStatus = z.infer<typeof ProviderCliStatus>;

export const ProviderMcpStatus = z.object({
  /** Some entry of the harness's MCP config points at the board's MCP URL, whatever it is named. */
  registered: z.boolean(),
  /** Whether the harness reports that entry as connected; null when it can't tell. */
  connected: z.boolean().nullable(),
  /** Where the entry is configured ("user", "local", "project"), when known. */
  scope: z.string().nullable(),
  /** The entry's name in the harness's config. */
  name: z.string().nullable(),
  /** What was found or why the check couldn't tell, in words. Never a URL or token. */
  detail: z.string().nullable(),
  /** The name of the board's entry when it is there but the user switched it off, so it isn't registered. */
  switchedOff: z.string().optional(),
  /** A name nothing in the config has, for adding the board by hand; absent when that isn't known. */
  freeName: z.string().optional(),
});
export type ProviderMcpStatus = z.infer<typeof ProviderMcpStatus>;

/** What the models scan found, for a provider that lists its models. */
export const ProviderModelsStatus = z.object({
  count: z.number().int().min(0),
  scannedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type ProviderModelsStatus = z.infer<typeof ProviderModelsStatus>;

/**
 * The folder links T3 Code makes in each of its private Antigravity profiles (`<T3 home>/userdata/providers/antigravity/
 * <profile>/`), to the same path under ~/.gemini. A regular file at one stops T3 linking it on every launch (t3code
 * #45309), so the board's skills never reach Antigravity threads there. The file links T3 also makes (AGENTS.md,
 * GEMINI.md, config/skills.json) aren't checked: a regular file there is the profile's own copy.
 */
export const T3_ANTIGRAVITY_LINKS = ["config/skills", "antigravity-cli/skills"] as const;
export const T3AntigravityLink = z.enum(T3_ANTIGRAVITY_LINKS);
export type T3AntigravityLink = z.infer<typeof T3AntigravityLink>;

/** A T3 Code Antigravity profile folder's name: the hex hash T3 names it by. */
export const T3AntigravityProfile = z.string().regex(/^[0-9a-f]{8,128}$/, "Not a T3 Code Antigravity profile");

/** A regular file where T3 Code puts a link, while what it links to exists: the repair deletes it. */
export const T3AntigravityBrokenLink = z.object({
  profile: T3AntigravityProfile,
  path: T3AntigravityLink,
  /** `placeholder`: a Cygwin-style `IntxLNK` stand-in for a link; `file`: any other regular file. */
  kind: z.enum(["placeholder", "file"]),
});
export type T3AntigravityBrokenLink = z.infer<typeof T3AntigravityBrokenLink>;

/** One link to repair, from the fixed list: never a free path. */
export const RepairT3AntigravityLinkInput = T3AntigravityBrokenLink.pick({ profile: true, path: true });
export type RepairT3AntigravityLinkInput = z.infer<typeof RepairT3AntigravityLinkInput>;

/** One provider as detected here, added or not. A part that doesn't apply to the provider is null. */
export const ProviderStatus = z.object({
  id: ProviderId,
  cli: ProviderCliStatus.nullable(),
  mcp: ProviderMcpStatus.nullable(),
  /** T3 Code's own status, and whether a token is saved. */
  t3: z
    .object({
      detected: z.boolean(),
      origin: z.string().nullable(),
      label: z.string().nullable(),
      liveStatus: z.enum(["off", "ok", "error"]),
      error: z.string().nullable(),
      tokenSet: z.boolean(),
    })
    .nullable(),
  /** Only scanned for an added provider; null otherwise. */
  models: ProviderModelsStatus.nullable(),
  /**
   * Where connecting it writes there, when that isn't where `ProviderInfo.writes` says (CLAUDE_CONFIG_DIR, CODEX_HOME);
   * null when it is. Left out where it wasn't looked at, as by a machine from before this: the place isn't known then.
   */
  movedTo: ProviderPlaces.nullable().optional(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

/** `GET /api/providers`: every provider, plus the MCP URL registrations were matched against. */
export const ProvidersStatus = z.object({
  mcpUrl: z.string(),
  checkedAt: z.string(),
  providers: z.array(ProviderStatus),
});
export type ProvidersStatus = z.infer<typeof ProvidersStatus>;

/** T3 Code's part of a provider status, from the integration's status and the settings. */
export const t3ProviderStatus = (
  status: T3IntegrationStatus,
  tokenSet: boolean,
): NonNullable<ProviderStatus["t3"]> => ({
  detected: status.detected,
  origin: status.origin,
  label: status.label,
  liveStatus: status.liveStatus,
  error: status.error,
  tokenSet,
});
