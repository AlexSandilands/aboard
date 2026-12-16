// Pure helpers for the settings page: its groups and sub-sections, scroll-spy, where old targets moved, and the
// provider its Providers page edits.
import { SAIL_RECURRING, ProviderId } from "@repo/contracts";
import { keybindingGroups } from "./keybindings.logic";

export const SETTINGS_GROUP_IDS = [
  "board",
  "keybindings",
  "tasks",
  "agents",
  "sail",
  "integrations",
  "project",
] as const;
export type SettingsGroupId = (typeof SETTINGS_GROUP_IDS)[number];

export interface SettingsSectionDef {
  /** Stable id, `<group>.<section>`: the element id and URL hash, and the prefix of its rows' ids. */
  id: string;
  label: string;
  /** Extra words the command palette matches on. */
  keywords: ReadonlyArray<string>;
}

export interface SettingsGroupDef {
  id: SettingsGroupId;
  label: string;
  sections: ReadonlyArray<SettingsSectionDef>;
}

const section = (id: string, label: string, keywords: ReadonlyArray<string> = []): SettingsSectionDef => ({
  id,
  label,
  keywords,
});

/** Every settings page and its sub-sections, in sidebar order. Section ids are stable: search targets them. */
export const SETTINGS_GROUPS: ReadonlyArray<SettingsGroupDef> = [
  {
    id: "board",
    label: "Board",
    sections: [
      section("board.appearance", "Appearance", ["theme", "dark", "light", "banner", "contrast", "font"]),
      section("board.notifications", "Notifications", ["pop-ups", "alerts", "quiet hours"]),
      section("board.time-zone", "Time zone", ["timezone", "clock", "utc", "local time", "schedule", "travel"]),
      section("board.desktop", "Desktop app", [
        "cortex",
        "board on screen",
        "switch board",
        "updates",
        "update",
        "version",
        "auto-update",
        "check for updates",
        "insiders",
        "pre-release",
        "restart to update",
        "release notes",
        "what's new",
        "changelog",
      ]),
      section("board.data", "Data", ["backup", "git", "machine name", "archived projects", "restore"]),
    ],
  },
  {
    id: "keybindings",
    label: "Keybindings",
    // One sub-section per group of the keybinding registry, so a command in a new group needs no wiring here.
    sections: keybindingGroups().map(({ label, sectionId }) =>
      section(sectionId, label, ["shortcuts", "hotkeys", "keys", "keyboard", "when"]),
    ),
  },
  {
    id: "tasks",
    label: "Tasks",
    sections: [
      section("tasks.new-tasks", "New tasks", ["templates", "issue import", "tickets", "github issues"]),
      section("tasks.planning", "Planning", ["plan tasks", "planning skill", "bulk planning"]),
      section("tasks.review", "Review", ["local review", "rounds", "board reviewer", "skill", "budget"]),
      section("tasks.suggestions", "Suggestions", ["suggested changes", "prompts", "skills", "improve", "accept"]),
    ],
  },
  {
    id: "agents",
    label: "Agents",
    // Providers come first: until one is added, the other sections have nothing to set and are hidden.
    sections: [
      section("agents.providers", "Providers", [
        "t3 code",
        "claude code",
        "codex",
        "antigravity",
        "agy",
        "mcp",
        "skill",
        "cli",
        "session",
        "pairing",
        "threads",
        "openai",
        "vs code",
        "add provider",
      ]),
      section("agents.models", "Models", [
        "light",
        "standard",
        "deep",
        "model",
        "suggested model",
        "session model",
        "--model",
        "t3 code",
        "claude code",
        "codex",
        "antigravity",
        "effort",
        "preferred provider",
        "model tiers",
        "custom model",
        "profile",
        "label",
        "model per label",
      ]),
      section("agents.handoffs", "Custom hand-offs", [
        "hand-off",
        "handoff",
        "custom prompt",
        "saved prompt",
        "preset",
        "hand-off menu",
        "skip dialog",
        "start without the dialog",
        "placeholder",
        "sandbox",
      ]),
      section("agents.operations", "Operations", [
        "operation",
        "reviewer model",
        "board reviewer",
        "pr review",
        "fix prs",
        "orchestrate",
        "digest",
        "issue import",
        "ask",
        "headless",
        "automation model",
      ]),
    ],
  },
  {
    id: "sail",
    label: "Sail",
    // Three tabs of one page, each a sub-section: the list of automations, their run history, and the engine's limits.
    sections: [
      section("sail.automations", "Automations", [
        "custom automations",
        "recurring tasks",
        "schedule",
        "needs you",
        "pause",
        "orchestrate",
        "triggers",
        "commands",
        "drafts",
        "import",
      ]),
      section("sail.runs", "Runs", ["run history", "history", "failed runs", "handover", "delete runs"]),
      section("sail.limits", "Limits & safety", [
        "limits",
        "quiet hours",
        "dry run",
        "preview everything",
        "caps",
        "concurrency",
        "variables",
        "worktrees",
      ]),
    ],
  },
  {
    id: "integrations",
    label: "Integrations",
    sections: [
      section("integrations.github", "GitHub", ["gh", "pull requests", "enterprise", "github app", "connect github"]),
      section("integrations.tickets", "Ticket systems", ["jira", "linear", "issue keys", "presets"]),
      section("integrations.terminal", "Terminal", ["open in terminal", "windows terminal", "sessions"]),
      section("integrations.fleet", "Fleet", [
        "machines",
        "remote",
        "runner",
        "ssh",
        "tailscale",
        "server",
        "another computer",
        "pairing code",
        "routes",
      ]),
      section("integrations.devices", "Devices", [
        "browsers",
        "agents",
        "credential",
        "token",
        "sign out",
        "signed in",
        "revoke",
        "connect an agent",
        "mcp",
      ]),
      section("integrations.boards", "Boards", [
        "new board",
        "another board",
        "switch board",
        "archive",
        "restore",
        "delete board",
        "move board",
        "migrate into cortex",
        "export",
        "import",
        "board file",
        "cortex",
        "personal",
        "work",
        "where is it stored",
        "folder",
        "other machines",
      ]),
      section("integrations.server", "Move server", [
        "move server",
        "migrate",
        "another machine",
        "always on",
        "move back",
        "rollback",
        "roll back",
        "new host",
        "cortex",
      ]),
      section("integrations.model-prices", "Model prices", ["litellm", "cost", "pricing", "usage", "tokens"]),
    ],
  },
  {
    id: "project",
    label: "Projects",
    sections: [
      // The project picked at the top of the page: itself, and the few settings it sets over the board's.
      section("project.general", "General", ["name", "icon", "folder", "workspace"]),
      section("project.checks", "Checks on each machine", [
        "checklist",
        "prerequisites",
        "pnpm",
        "node version",
        "tools",
        "regenerate",
      ]),
      section("project.overrides", "This project's overrides", [
        "per project",
        "override",
        "planning skill",
        "review skill",
        "reviewer model",
      ]),
      section("project.danger-zone", "Danger zone", ["archive", "move", "board", "delete"]),
    ],
  },
];

export function isSettingsGroup(value: unknown): value is SettingsGroupId {
  return typeof value === "string" && (SETTINGS_GROUP_IDS as ReadonlyArray<string>).includes(value);
}

export function settingsGroup(id: SettingsGroupId): SettingsGroupDef {
  return SETTINGS_GROUPS.find((group) => group.id === id)!;
}

/** The provider sections that moved out of Integrations, by their old id. */
const MOVED_PROVIDER_SECTIONS: Record<string, ProviderId> = {
  "integrations.t3-code": "t3-code",
  "integrations.claude-code": "claude-code",
  "integrations.copilot": "copilot-cli",
  "integrations.codex": "codex",
};

/** Rows that were renamed when they moved, by their old id after the section. */
const MOVED_PROVIDER_ROWS: Record<string, string> = {
  "providers.t3-code.connection": "providers.t3-code.status",
  "providers.copilot-cli.cli": "providers.copilot-cli.mcp",
};

/**
 * Targets that moved to the Models page, or to their own section, by their old id; one ending in "." moves every row
 * under it.
 */
const MOVED_TARGETS: ReadonlyArray<[string, string]> = [
  ["models.tiers.custom.", "models.custom."],
  ["models.tiers.custom", "models.custom.list"],
  ["models.tiers", "models.tiers.list"],
  ["tasks.review.model", "models.operations.reviewer"],
  ["tasks.new-tasks.import-model", "models.operations.issueImport"],
  // The project page's old overrides sections, gathered in its overrides section.
  ["project.review-skill.model", "project.overrides.reviewer"],
  ["project.models.reviewer", "project.overrides.reviewer"],
  ["project.models", "project.overrides"],
  ["project.review-skill.skill", "project.overrides.review-skill"],
  ["project.review-skill", "project.overrides"],
  ["project.plan-skill.skill", "project.overrides.plan-skill"],
  ["project.plan-skill", "project.overrides"],
  ["project.recurring.rules", `sail.automations.${SAIL_RECURRING}`],
  ["project.recurring.examples", `sail.automations.${SAIL_RECURRING}`],
  ["project.recurring", `sail.automations.${SAIL_RECURRING}`],
];

/**
 * The Providers and Models pages, merged into Agents: their old targets by prefix (the longest that matches wins), so
 * bookmarks and links into either keep working.
 */
const MOVED_TO_AGENTS: ReadonlyArray<[string, string]> = [
  ["providers", "agents.providers"],
  ["models.operations", "agents.operations"],
  ["models.tiers", "agents.models.tiers"],
  ["models.custom", "agents.models.custom"],
  ["models", "agents.models"],
];

function movedToAgents(target: string): string {
  for (const [old, moved] of MOVED_TO_AGENTS) {
    if (target === old || target.startsWith(`${old}.`)) return moved + target.slice(old.length);
  }
  return target;
}

/** The Sail tab a target is on. */
export type SailTab = "automations" | "runs" | "limits";

export function sailTabOf(target: string | null | undefined): SailTab {
  if (target === "sail.runs" || target?.startsWith("sail.runs.")) return "runs";
  if (target === "sail.limits" || target?.startsWith("sail.limits.")) return "limits";
  return "automations";
}

/** Rows of the Automations tab that aren't automations. */
const AUTOMATIONS_TAB_ROWS: ReadonlySet<string> = new Set(["pause-sail", "needs-you"]);

/** The automation a target selects (`sail.automations.review_prs` → review_prs), or null. */
export function automationOfTarget(target: string | null | undefined): string | null {
  const prefix = "sail.automations.";
  if (!target?.startsWith(prefix)) return null;
  const key = target.slice(prefix.length);
  return key === "" || AUTOMATIONS_TAB_ROWS.has(key) ? null : key;
}

/**
 * The board rows a project overrides, by their id, and the project's own row on the Projects page. A link to one of
 * them in a project's scope (`?project=`, from when each page had the project picker) means that project's row.
 */
const PROJECT_OVERRIDE_ROWS: ReadonlyArray<[string, string]> = [
  ["tasks.planning.skill", "project.overrides.plan-skill"],
  ["tasks.review.skill", "project.overrides.review-skill"],
  ["agents.operations.reviewer", "project.overrides.reviewer"],
];

/**
 * A target from before it moved: a provider's from before providers had their own page
 * (`integrations.claude-code.cli-path`, a bookmark or an old link) and anything on the old Providers and Models pages
 * as it is now on Agents (`agents.providers.claude-code.cli-path`), and the model settings that moved to the Models
 * page. Any other target as it is. With a project, a board row it overrides is read as its row on the Projects page.
 */
export function redirectSettingsTarget(target: string, project?: string | null): string {
  const moved = movedTarget(target);
  if (!project) return moved;
  return PROJECT_OVERRIDE_ROWS.find(([row]) => row === moved)?.[1] ?? moved;
}

function movedTarget(target: string): string {
  for (const [old, moved] of MOVED_TARGETS) {
    if (old.endsWith(".") ? target.startsWith(old) : target === old) {
      return movedToAgents(old.endsWith(".") ? moved + target.slice(old.length) : moved);
    }
  }
  for (const [old, provider] of Object.entries(MOVED_PROVIDER_SECTIONS)) {
    if (target !== old && !target.startsWith(`${old}.`)) continue;
    const moved = `providers.${provider}${target.slice(old.length)}`;
    return movedToAgents(MOVED_PROVIDER_ROWS[moved] ?? moved);
  }
  return movedToAgents(MOVED_PROVIDER_ROWS[target] ?? target);
}

/**
 * Where a settings target lives: a group (`"tasks"`), a section (`"tasks.review"`) or a row
 * (`"agents.providers.claude-code.cli-path"`). The group is the first segment; anything longer is the anchor to scroll
 * to. Null when the first segment isn't a group. An old target is read as the one it moved to, and with a project a
 * board row it overrides as the project's row.
 */
export function parseSettingsTarget(
  target: string,
  project?: string | null,
): { group: SettingsGroupId; anchor: string | null } | null {
  const current = redirectSettingsTarget(target, project);
  const group = current.split(".")[0];
  if (!isSettingsGroup(group)) return null;
  return { group, anchor: current === group ? null : current };
}

/** The provider a Providers target is about (`agents.providers.codex.cli-path` → codex), or null. */
export function providerOfTarget(target: string | null | undefined): ProviderId | null {
  const [group, page, id] = (target ?? "").split(".");
  const parsed = ProviderId.safeParse(id);
  return group === "agents" && page === "providers" && parsed.success ? parsed.data : null;
}

/** Sections that only exist in the desktop app. */
export const DESKTOP_ONLY_SECTIONS: ReadonlySet<string> = new Set(["board.desktop"]);

/**
 * Sections only a board in the cloud has, with every row in them: one on a computer goes by that computer's clock, and
 * nobody signs in to it.
 */
const CLOUD_ONLY_SECTIONS: ReadonlySet<string> = new Set([
  "board.time-zone",
  "integrations.devices",
  "integrations.server",
]);

/** Rows only a board in the cloud has, some in place of those that set up the user's computer. */
const CLOUD_ONLY_ROWS: ReadonlySet<string> = new Set([
  "project.general.repository",
  "integrations.boards.old",
  "integrations.boards.old-bring",
  "integrations.boards.old-brought",
  "integrations.boards.files",
  "integrations.boards.export",
  "integrations.boards.import",
  "integrations.fleet.always-on",
  "board.data.backup-none",
  "board.data.backup-bucket",
  "board.data.backup-github",
]);

/** The rows those replace: a section, whose note stays, loses the rows in it. */
const NOT_IN_CLOUD: ReadonlyArray<string> = [
  "project.general.folder",
  "project.general.t3-project",
  "project.overrides.review-skill",
  "project.overrides.reviewer",
  "project.checks",
  "tasks.new-tasks.import-enabled",
  "tasks.new-tasks.import-budget",
  "agents.providers",
  "tasks.review",
  "integrations.terminal",
  "integrations.fleet.runner",
  "integrations.boards.migrate",
  "board.data.backup-setup",
  "board.data.backup-local-only",
  "board.data.backup-enabled",
  "board.data.backup-folder",
  "board.data.backup-remote",
  "board.data.backup-reset",
];

/** Sections a board in the cloud leaves out whole, with no note in their place. */
const SECTIONS_NOT_IN_CLOUD: ReadonlySet<string> = new Set(["project.checks"]);

/** Whether the page has the row, here or on a board in the cloud, so that search only finds what is there. */
export function rowIsShown(id: string, inCloud: boolean): boolean {
  if (!inCloud) return !CLOUD_ONLY_ROWS.has(id) && !CLOUD_ONLY_SECTIONS.has(sectionOf(id)?.id ?? "");
  // The sections themselves have a place in the list (two dots make a row).
  if (id.split(".").length < 3) return !SECTIONS_NOT_IN_CLOUD.has(id);
  return !NOT_IN_CLOUD.some((gone) => id === gone || id.startsWith(`${gone}.`) || id.startsWith(`${gone}-`));
}

/**
 * The sub-sections the list shows for a group: on Agents only Providers until the user adds one, since Models and
 * Operations have nothing to set without one (a board in the cloud has Custom hand-offs too, which start on its
 * machines); Board's Desktop app only in the desktop shell; and those of a board in the cloud, or of one at home, only
 * there.
 */
export function visibleSections(
  group: SettingsGroupDef,
  added: ReadonlyArray<{ id: ProviderId }> | undefined,
  desktop = false,
  inCloud = false,
): ReadonlyArray<SettingsSectionDef> {
  const hidden = (s: SettingsSectionDef) =>
    (!desktop && DESKTOP_ONLY_SECTIONS.has(s.id)) || (inCloud ? SECTIONS_NOT_IN_CLOUD : CLOUD_ONLY_SECTIONS).has(s.id);
  if (group.sections.some(hidden)) return group.sections.filter((s) => !hidden(s));
  if (group.id !== "agents" || (added?.length ?? 0) > 0) return group.sections;
  return group.sections.filter(
    (entry) => entry.id === "agents.providers" || (inCloud && entry.id === "agents.handoffs"),
  );
}

/** The sidebar section that holds an anchor (a section id, or a row id under one). */
export function sectionOf(anchor: string): SettingsSectionDef | null {
  for (const group of SETTINGS_GROUPS) {
    for (const entry of group.sections) {
      if (anchor === entry.id || anchor.startsWith(`${entry.id}.`)) return entry;
    }
  }
  return null;
}

/** The section listing what an editor sub-page edits, which leaving the editor returns to. */
export function editorListSection(group: SettingsGroupId): string {
  switch (group) {
    case "tasks":
      return "tasks.new-tasks";
    case "sail":
      return "sail.automations";
    // The rule editor's path is still under project/, but the rules are listed in the Recurring tasks automation.
    case "project":
      return `sail.automations.${SAIL_RECURRING}`;
    default:
      return group;
  }
}

/**
 * Whether a settings path is an editor sub-page (`/settings/sail/custom/new`) rather than a page: the Sail
 * tabs at `/settings/sail/runs/…` and `/settings/sail/limits` are pages.
 */
export function isEditorPath(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length <= 2) return false;
  return !(parts[1] === "sail" && (parts[2] === "runs" || parts[2] === "limits"));
}

/** The top bar's crumbs: Settings, the group, then the editor open on a sub-page. */
export function settingsCrumbs(group: SettingsGroupId, editor: string | null): string[] {
  return ["Settings", settingsGroup(group).label, ...(editor ? [editor] : [])];
}

export interface SettingsPaletteEntry {
  /** The settings target: a group id or a section id. */
  target: string;
  title: string;
  searchTerms: string[];
  /** Groups always show; sections only once the user types, so the root list stays short. */
  isGroup: boolean;
}

/** "Settings: <group>" and "Settings: <section>" for the command palette. */
export function settingsPaletteEntries(inCloud = false): SettingsPaletteEntry[] {
  return SETTINGS_GROUPS.flatMap((group) => [
    {
      target: group.id,
      title: `Settings: ${group.label}`,
      searchTerms: ["preferences", ...group.sections.map((s) => s.label)],
      isGroup: true,
    },
    // A section named like its group (Sail's own) is the top of the group's page: the group entry covers it.
    ...group.sections
      .filter((entry) => entry.label !== group.label && rowIsShown(entry.id, inCloud))
      .map((entry) => ({
        target: entry.id,
        title: `Settings: ${entry.label}`,
        searchTerms: ["preferences", group.label, ...entry.keywords],
        isGroup: false,
      })),
  ]);
}
