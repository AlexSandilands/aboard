// Pure helpers for the settings page: its pages under their headings, the sections each shows, where old targets
// moved, and the provider or automation a target picks.
import { isScopedPage } from "./settingsScope.logic";
import {
  NOTIFICATION_KIND_SWITCH,
  NotificationKind,
  PROVIDERS,
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_ORCHESTRATE,
  SAIL_RECURRING,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  ProviderId,
  type SessionInfo,
} from "@repo/contracts";
import { keybindingGroups } from "../keybindings.logic";

/** Every settings page: its address is `/settings/<id>`. */
export const SETTINGS_PAGE_IDS = [
  "general",
  "appearance",
  "keybindings",
  "projects",
  "tasks",
  "source-control",
  "providers",
  "models",
  "skills",
  "handoffs",
  "automations",
  "agent-controls",
  "cortex",
  "devices",
  "boards",
  "backups",
] as const;
export type SettingsPageId = (typeof SETTINGS_PAGE_IDS)[number];

/** The page Settings opens on, and what an address or a target nothing knows reads as. */
export const FIRST_SETTINGS_PAGE: SettingsPageId = "general";

export interface SettingsSectionDef {
  /** Stable id: the element id and URL hash, and the start of its rows' ids. */
  id: string;
  label: string;
  /** Extra words the command palette matches on. */
  keywords: ReadonlyArray<string>;
  /** The rows it shows whose ids don't start with its own: they keep the id they had on the page they came from. */
  rows: ReadonlyArray<string>;
}

export interface SettingsPageDef {
  id: SettingsPageId;
  label: string;
  /** In the order the page shows them. A page's only section has the page's name. */
  sections: ReadonlyArray<SettingsSectionDef>;
}

export interface SettingsGroupDef {
  label: string;
  pages: ReadonlyArray<SettingsPageDef>;
}

const section = (
  id: string,
  label: string,
  keywords: ReadonlyArray<string> = [],
  rows: ReadonlyArray<string> = [],
): SettingsSectionDef => ({ id, label, keywords, rows });

/** The built-in automation whose page has each of these models. */
const AUTOMATION_OF_MODEL: Readonly<Record<string, string>> = {
  "agents.operations.taskRun": SAIL_START_PLANNED,
  "agents.operations.prReview": SAIL_REVIEW_PRS,
  "agents.operations.prFix": SAIL_FIX_PRS,
  "agents.operations.orchestrate": SAIL_ORCHESTRATE,
  "agents.operations.improve": SAIL_IMPROVE,
};

/**
 * The sidebar: the pages under their headings, and the sections on each. This is the one place that says which page a
 * setting is on. Section ids are stable and say nothing about the page: search, links and bookmarks target them.
 */
export const SETTINGS_GROUPS: ReadonlyArray<SettingsGroupDef> = [
  {
    label: "App",
    pages: [
      {
        id: "general",
        label: "General",
        sections: [
          section("board.setup", "Setup", ["setup guide", "get started", "onboarding", "first steps", "wizard"]),
          section(
            "board.view",
            "Board",
            ["cards", "lanes"],
            [
              "board.appearance.scroll-to-task",
              "board.appearance.merge-on-cards",
              "board.appearance.pinned-lane-height",
            ],
          ),
          section("board.notifications", "Notifications", ["pop-ups", "alerts"]),
          section("board.desktop", "Desktop app", [
            "cortex",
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
        ],
      },
      {
        id: "appearance",
        label: "Appearance",
        sections: [section("board.appearance", "Appearance", ["theme", "dark", "light", "banner", "contrast", "font"])],
      },
      {
        id: "keybindings",
        label: "Keybindings",
        // One section per group of the keybinding registry, so a command in a new group needs no wiring here.
        sections: keybindingGroups().map(({ label, sectionId }) =>
          section(sectionId, label, ["shortcuts", "hotkeys", "keys", "keyboard", "when"]),
        ),
      },
    ],
  },
  {
    label: "Workflow",
    pages: [
      {
        id: "projects",
        label: "Projects",
        sections: [
          // The project picked in the list: itself, and the few settings it sets over the board's.
          section("project.general", "Project", ["name", "icon", "folder", "workspace", "runs on", "target branch"]),
          section("project.checks", "Checks", [
            "machine",
            "checklist",
            "prerequisites",
            "pnpm",
            "node version",
            "tools",
            "propose",
            "verify",
          ]),
          section("project.overrides", "Planning and review per project", [
            "per project",
            "override",
            "planning skill",
            "review skill",
            "reviewer model",
          ]),
          section("project.danger-zone", "Archive or delete", ["archive", "move", "board", "delete"]),
          section("board.data.archived-projects", "Archived projects", ["restore", "unarchive"]),
        ],
      },
      {
        id: "tasks",
        label: "Tasks",
        sections: [
          section(
            "tasks.review",
            "Planning and review",
            ["local review", "rounds", "backup reviewer", "board reviewer", "skill", "plan tasks", "bulk planning"],
            ["tasks.planning.skill", "agents.operations.reviewer", "agents.operations.boardReviewer"],
          ),
          section(
            "board.data.recently-deleted",
            "Recently deleted",
            ["trash", "deleted tasks", "restore"],
            ["board.data.trash-retention"],
          ),
        ],
      },
      {
        id: "source-control",
        label: "Source control & issues",
        sections: [
          section("integrations.github", "GitHub", [
            "gh",
            "pull requests",
            "enterprise",
            "github app",
            "connect github",
          ]),
          section("integrations.tickets", "Issue trackers", [
            "ticket systems",
            "jira",
            "linear",
            "issue keys",
            "presets",
          ]),
          section(
            "tasks.new-tasks.issue-import",
            "Importing issues",
            ["issue import", "new tasks", "tickets", "github issues"],
            ["tasks.new-tasks.import-enabled", "agents.operations.issueImport"],
          ),
        ],
      },
    ],
  },
  {
    label: "Agents",
    pages: [
      {
        id: "providers",
        label: "Providers",
        sections: [
          section("agents.providers", "Providers", [
            "t3 code",
            "claude code",
            "codex",
            "antigravity",
            "agy",
            "mcp",
            "cli",
            "session",
            "machine",
            "rescan",
            "version",
            "installed",
            "threads",
            "openai",
            "vs code",
            "add provider",
          ]),
        ],
      },
      {
        id: "models",
        label: "Models",
        sections: [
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
        ],
      },
      {
        id: "skills",
        label: "Skills",
        sections: [
          section("agents.skills", "Skills", [
            "skill",
            "skills",
            "skill.md",
            "skill sync",
            "sync now",
            "use the server's",
            "changed by hand",
            "add skill",
            "board skill",
            "snippet",
          ]),
          section("tasks.suggestions", "Suggested changes", ["suggestions", "prompts", "skills", "improve", "accept"]),
        ],
      },
      {
        id: "handoffs",
        label: "Custom hand-offs",
        sections: [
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
        ],
      },
    ],
  },
  {
    label: "Sail",
    pages: [
      {
        id: "automations",
        label: "Automations",
        // Two tabs of one page: the list of automations, and their run history.
        sections: [
          section(
            "sail.automations",
            "Automations",
            [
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
              "automation model",
            ],
            Object.keys(AUTOMATION_OF_MODEL),
          ),
          section("sail.runs", "Runs", ["run history", "history", "failed runs", "handover", "delete runs"]),
        ],
      },
      {
        id: "agent-controls",
        label: "Agent controls",
        sections: [
          section("sail.limits", "Agent controls", [
            "limits",
            "limits & safety",
            "caps",
            "concurrency",
            "timeout",
            "defaults",
          ]),
        ],
      },
    ],
  },
  {
    // The server's, for every board on it: its machines, who holds a credential, its boards and their backups.
    label: "Server",
    pages: [
      {
        id: "cortex",
        label: "Cortex",
        sections: [
          section("server.fleet", "Machines", [
            "fleet",
            "map",
            "remote",
            "runner",
            "tailscale",
            "server",
            "another computer",
            "join code",
            "session history",
            "transcripts",
          ]),
          section("board.time-zone", "Time zone", ["timezone", "clock", "utc", "local time", "schedule", "travel"]),
          section("server.updates", "Updates", ["version", "upgrade", "new version", "release", "docker", "railway"]),
          section("server.moves", "Move server", [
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
        ],
      },
      {
        id: "devices",
        label: "Sign-in & devices",
        sections: [
          section("server.devices", "Sign-in & devices", [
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
        ],
      },
      {
        id: "boards",
        label: "Boards",
        sections: [
          section("server.boards", "Boards", [
            "new board",
            "another board",
            "switch board",
            "archive",
            "restore",
            "delete board",
            "migrate into cortex",
            "export",
            "import",
            "add from a file",
            "download",
            "board file",
            "cortex",
            "personal",
            "work",
            "where is it stored",
            "folder",
            "other machines",
          ]),
        ],
      },
      {
        id: "backups",
        label: "Backups",
        sections: [
          section(
            "board.data.backup",
            "Backups",
            ["backup", "git", "github", "restore", "download"],
            [
              "board.data.backup-bucket",
              "board.data.backup-github",
              "board.data.backup-restore",
              "board.data.download-all",
            ],
          ),
        ],
      },
    ],
  },
];

export const SETTINGS_PAGES: ReadonlyArray<SettingsPageDef> = SETTINGS_GROUPS.flatMap((group) => group.pages);

export function isSettingsPage(value: unknown): value is SettingsPageId {
  return typeof value === "string" && (SETTINGS_PAGE_IDS as ReadonlyArray<string>).includes(value);
}

export function settingsPage(id: SettingsPageId): SettingsPageDef {
  return SETTINGS_PAGES.find((page) => page.id === id)!;
}

/** The heading a page sits under. */
export function groupOfPage(id: SettingsPageId): SettingsGroupDef {
  return SETTINGS_GROUPS.find((group) => group.pages.some((page) => page.id === id))!;
}

const isUnder = (target: string, id: string) => target === id || target.startsWith(`${id}.`);

interface Place {
  page: SettingsPageDef;
  section: SettingsSectionDef;
  /** How much of the target the section's own id, or its row's, covers. */
  length: number;
}

/** Where a target is, or null when no section holds it. The longest id that matches wins. */
function placeOf(target: string): Place | null {
  let best: Place | null = null;
  for (const page of SETTINGS_PAGES) {
    for (const entry of page.sections) {
      for (const id of [entry.id, ...entry.rows]) {
        if (isUnder(target, id) && id.length > (best?.length ?? 0)) best = { page, section: entry, length: id.length };
      }
    }
  }
  return best;
}

/** The section that holds a target (a section id, or a row id under one). */
export const sectionOf = (target: string): SettingsSectionDef | null => placeOf(target)?.section ?? null;

/**
 * Where old targets and addresses go: `[from, to]`, the longest `from` that matches winning. `x.*` moves x and every
 * row under it, each keeping the rest of its id; plain `x` sends x, and what is under it unless `x.*` is listed too,
 * to one place. `to` is a page or a target of now.
 */
const MOVED: ReadonlyArray<[from: string, to: string]> = [
  // The eight groups from before each page had its own address: `/settings/board`, `/settings/sail`…
  ["board", "general"],
  ["agents", "providers"],
  ["sail", "automations"],
  ["integrations", "source-control"],
  ["server", "cortex"],
  ["project", "projects"],
  // Switches that are gone, from when Appearance had the board's.
  ["board.appearance.priority-lane", "board.view"],
  ["board.appearance.side-nav", "board.view"],
  ["board.appearance.sail-countdown", "board.view"],
  ["board.desktop.board", "board.desktop"],
  ["board.desktop.release-notes", "board.desktop.version"],
  // Sections whose parts went to different pages.
  ["board.data", "board.data.backup"],
  ["tasks.new-tasks", "tasks"],
  // Planning was a section of its own on Tasks, and the ticket systems a card.
  ["tasks.planning", "tasks.planning.skill"],
  ["integrations.tickets.status", "integrations.tickets"],
  // Providers and Models as pages of their own, before Agents gathered them.
  ["providers.*", "agents.providers.*"],
  ["models.*", "agents.models.*"],
  ["models.tiers", "agents.models.tiers.list"],
  ["models.tiers.custom", "agents.models.custom.list"],
  ["models.tiers.custom.*", "agents.models.custom.*"],
  ["models.operations.*", "agents.operations.*"],
  ["tasks.review.model", "agents.operations.reviewer"],
  ["tasks.new-tasks.import-model", "agents.operations.issueImport"],
  // The list of every kind of run's model, before each was on the page of what it is for.
  ["agents.operations", "agents.models"],
  ["agents.operations.review", "tasks.review"],
  ["agents.operations.sail", "sail.automations"],
  ["agents.operations.customTask", "sail.automations"],
  ["agents.operations.customDetached", "sail.automations"],
  // The two cards of Agent controls, before one with an Advanced fold.
  ["sail.limits.concurrency", "sail.limits"],
  ["sail.limits.agent-defaults", "sail.limits"],
  // The providers' sections in Integrations.
  ["integrations.t3-code.*", "agents.providers.t3-code.*"],
  ["integrations.claude-code.*", "agents.providers.claude-code.*"],
  ["integrations.copilot.*", "agents.providers.copilot-cli.*"],
  ["integrations.codex.*", "agents.providers.codex.*"],
  // The server's sections in Integrations.
  ["integrations.fleet.list", "server.fleet"],
  ["integrations.fleet.*", "server.fleet.*"],
  ["integrations.devices.*", "server.devices.*"],
  ["integrations.boards.*", "server.boards.*"],
  // The rows of board files and of the old boards, before each was a button or a line above the list.
  ["server.boards.old-bring", "server.boards.old"],
  ["server.boards.old-brought", "server.boards.old"],
  ["server.boards.import", "server.boards.files"],
  ["server.boards.export", "server.boards.list"],
  ["integrations.boards.old-bring", "server.boards.old"],
  ["integrations.boards.old-brought", "server.boards.old"],
  ["integrations.boards.import", "server.boards.files"],
  ["integrations.boards.export", "server.boards.list"],
  ["integrations.server.*", "server.moves.*"],
  // The Fleet's list, and its offer of an always-on machine, before the Cortex page.
  ["server.fleet.list", "server.fleet"],
  ["server.fleet.always-on", "server.moves"],
  // The project page's old overrides sections, gathered in its overrides section.
  ["project.review-skill", "project.overrides"],
  ["project.review-skill.model", "project.overrides.reviewer"],
  ["project.review-skill.skill", "project.overrides.review-skill"],
  ["project.models", "project.overrides"],
  ["project.models.reviewer", "project.overrides.reviewer"],
  ["project.plan-skill", "project.overrides"],
  ["project.plan-skill.skill", "project.overrides.plan-skill"],
  ["project.recurring", `sail.automations.${SAIL_RECURRING}`],
];

function moved(target: string): string {
  // A target that a section holds stays there: only an entry for a longer part of it moves it (`tasks.review.model`).
  const held = placeOf(target)?.length ?? 0;
  let best: { length: number; to: string } | null = null;
  for (const [from, to] of MOVED) {
    const keepsRest = from.endsWith(".*");
    const id = keepsRest ? from.slice(0, -2) : from;
    if (!isUnder(target, id) || id.length <= held) continue;
    // With both listed for one id, the plain entry is for the id itself and the other for what is under it.
    const beats = !best || id.length > best.length || (id.length === best.length && keepsRest === (target !== id));
    if (beats) best = { length: id.length, to: keepsRest ? to.slice(0, -2) + target.slice(id.length) : to };
  }
  if (!best) return target;
  // An old target can point at one that has moved since.
  return isSettingsPage(best.to) ? best.to : moved(best.to);
}

/** A provider's rows that are still where they were; the board-wide ones for T3 Code too. */
const PROVIDER_ROWS: ReadonlySet<string> = new Set([
  "cli-path",
  "mcp",
  "handoff-menus",
  "open-links-in",
  "agent-threads",
  "connection",
]);

/**
 * A provider's row as it is now. Its status, version and sign-in are on its command's row; a provider with no CLI (T3
 * Code) has its connection, and one the board no longer offers, the Providers section.
 */
function providerRow(target: string): string {
  const [group, page, id, row] = target.split(".");
  const provider = ProviderId.safeParse(id);
  if (group !== "agents" || page !== "providers" || !provider.success) return target;
  if (!PROVIDERS[provider.data].offered) return "agents.providers";
  if (row === undefined || PROVIDER_ROWS.has(row)) return target;
  return PROVIDERS[provider.data].cli ? `agents.providers.${id}.cli-path` : `agents.providers.${id}.connection`;
}

/** The switch a kind of notification follows, for a link from when each kind had its own. */
function notificationRow(target: string): string {
  const kind = NotificationKind.safeParse(/^board\.notifications\.kind-(.+)$/.exec(target)?.[1]);
  if (!kind.success) return target;
  const by = NOTIFICATION_KIND_SWITCH[kind.data];
  return by ? `board.notifications.group-${by}` : "board.notifications";
}

/** Whether a target is in the run history, a window opened from the Automations page. */
export const isRunsTarget = (target: string | null | undefined): boolean => !!target && isUnder(target, "sail.runs");

/** Rows of the Automations page that aren't automations. */
const AUTOMATIONS_PAGE_ROWS: ReadonlySet<string> = new Set(["pause-sail", "needs-you"]);

/** The automation a target selects (`sail.automations.review_prs`, or its model's row → review_prs), or null. */
export function automationOfTarget(target: string | null | undefined): string | null {
  const byModel = target ? AUTOMATION_OF_MODEL[target] : undefined;
  if (byModel) return byModel;
  const prefix = "sail.automations.";
  if (!target?.startsWith(prefix)) return null;
  const key = target.slice(prefix.length);
  return key === "" || AUTOMATIONS_PAGE_ROWS.has(key) ? null : key;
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
 * A target as it is now: a page, or a section or row under one, with old ones read through `MOVED`. With a project, a
 * board row it overrides is read as its row on the Projects page. A target nothing knows comes back as it was.
 */
export function redirectSettingsTarget(target: string, project?: string | null): string {
  if (isSettingsPage(target)) return target;
  const now = notificationRow(providerRow(moved(target)));
  if (!project) return now;
  return PROJECT_OVERRIDE_ROWS.find(([row]) => row === now)?.[1] ?? now;
}

/**
 * Where a settings target lives: a page (`"tasks"`), a section (`"tasks.review"`) or a row
 * (`"agents.providers.claude-code.cli-path"`), as its page and the anchor to scroll to there (null for the page
 * itself). Null when nothing knows it. Old targets are read as in `redirectSettingsTarget`.
 */
export function parseSettingsTarget(
  target: string,
  project?: string | null,
): { page: SettingsPageId; anchor: string | null } | null {
  const now = redirectSettingsTarget(target, project);
  if (isSettingsPage(now)) return { page: now, anchor: null };
  const place = placeOf(now);
  return place && { page: place.page.id, anchor: now };
}

/**
 * Where `/settings/<address>#<hash>` is now, or null when it is right as it is: an address from before a setting moved,
 * or one whose setting another page shows. `runs` is the run history, which has an address of its own.
 */
export function settingsRedirect(
  address: string,
  hash: string,
  project?: string | null,
): { page: SettingsPageId; anchor: string | null; runs: boolean } | null {
  // An address that is no page may be an old one, and its hash says more of where it pointed.
  const onPage = isSettingsPage(address) ? address : null;
  const target = (hash ? parseSettingsTarget(hash, project) : null) ?? parseSettingsTarget(address, project);
  const page = target?.page ?? FIRST_SETTINGS_PAGE;
  const anchor = target?.anchor ?? null;
  const runs = isRunsTarget(anchor);
  // A hash that names no setting is left alone.
  if (!runs && page === onPage && (anchor === null || anchor === hash)) return null;
  return { page, anchor, runs };
}

/**
 * Where `/settings/<old path>` under one of the old groups is now: the rest of the path moves along, and the group
 * itself is its page.
 */
export function movedSettingsPath(path: string): string {
  const [group = "", rest = ""] = path.split(/\/(.*)/s);
  if (rest === "") return parseSettingsTarget(group)?.page ?? FIRST_SETTINGS_PAGE;
  return path === "sail/limits" ? "agent-controls" : `automations/${rest}`;
}

/**
 * The provider a Providers target is about (`agents.providers.codex.cli-path` → codex, and
 * `agents.providers.machine-<id>.codex.cli-path`, another machine's row, too), or null.
 */
export function providerOfTarget(target: string | null | undefined): ProviderId | null {
  const [group, page, first, second] = (target ?? "").split(".");
  const id = first?.startsWith("machine-") ? second : first;
  const parsed = ProviderId.safeParse(id);
  return group === "agents" && page === "providers" && parsed.success ? parsed.data : null;
}

/**
 * Whether a target is a provider's own item in the list, where its switch is, and not a row of its detail: on a phone
 * only one of the two shows.
 */
export const isProviderItem = (target: string): boolean => target === `agents.providers.${providerOfTarget(target)}`;

/** Whether a target is a machine's row in a provider's detail, which a search of its machines can leave out. */
export const isProviderMachineRow = (target: string): boolean =>
  providerOfTarget(target) !== null && /\.(cli-path|connection|mcp)$/.test(target);

/** Sections that only exist in the desktop app. */
export const DESKTOP_ONLY_SECTIONS: ReadonlySet<string> = new Set(["board.desktop"]);

/** What decides which pages there are. Undefined while it isn't known yet. */
export interface SettingsSetup {
  /** Whether anyone needs a credential here: where people sign in, and where other computers reach a local server. */
  signsIn: boolean | undefined;
  /** Whether a provider is on. */
  hasProvider: boolean | undefined;
  /** Whether agents suggested changes, decided ones included: answering the last must not take its page away. */
  hasSuggestions: boolean | undefined;
  /** Whether this device can manage Cortex (ADR 0051). One that can't has a single Server page, where it can ask to. */
  manages: boolean | undefined;
}

/** `signsIn`, from what the server says of itself. */
export const needsCredentials = ({ signIn, network }: Pick<SessionInfo, "signIn" | "network">): boolean =>
  signIn !== "local" || network;

interface PageNeeds {
  /** All of these; of the ones in a list of its own, one is enough. */
  needs: ReadonlyArray<ReadonlyArray<keyof SettingsSetup>>;
  /** The page to open in its place where the setup has none of them. */
  instead: SettingsPageId;
}

/** The pages that need something of the setup. */
const PAGE_NEEDS: Partial<Record<SettingsPageId, PageNeeds>> = {
  devices: { needs: [["manages"], ["signsIn"]], instead: "cortex" },
  boards: { needs: [["manages"]], instead: "cortex" },
  backups: { needs: [["manages"]], instead: "cortex" },
  // Both have nothing to set until a provider is on, but suggestions are answered on Skills alone.
  models: { needs: [["hasProvider"]], instead: "providers" },
  skills: { needs: [["hasProvider", "hasSuggestions"]], instead: "providers" },
};

/** Whether only a device that can manage Cortex has the page. */
export const isManagersPage = (page: SettingsPageId): boolean =>
  PAGE_NEEDS[page]?.needs.some((some) => some.includes("manages")) ?? false;

/** Whether the sidebar, search and the palette list a page. Not while its setup isn't known, so none flashes by. */
export function isPageShown(page: SettingsPageId, setup: SettingsSetup): boolean {
  const rule = PAGE_NEEDS[page];
  return !rule || rule.needs.every((some) => some.some((need) => setup[need] === true));
}

/**
 * Whether search and the palette list something on a page: the page itself, or a setting on it. The Cortex page of a
 * device that can't manage it has none of its settings, only the button that asks.
 */
export const isTargetShown = (page: SettingsPageId, isPage: boolean, setup: SettingsSetup): boolean =>
  isPageShown(page, setup) && (isPage || page !== "cortex" || setup.manages === true);

/** The page to open instead of one this setup doesn't have; null when it has it, or that isn't known yet. */
export function pageInstead(page: SettingsPageId, setup: SettingsSetup): SettingsPageId | null {
  const rule = PAGE_NEEDS[page];
  return rule?.needs.some((some) => some.every((need) => setup[need] === false)) ? rule.instead : null;
}

/** `/settings/automations/custom/new` → ["automations", "custom", "new"]. */
const settingsPathParts = (pathname: string) => pathname.split("/").filter(Boolean).slice(1);

/** The page a settings path is on, or null. */
export function pageOfPath(pathname: string): SettingsPageId | null {
  const [page] = settingsPathParts(pathname);
  return isSettingsPage(page) ? page : null;
}

/** Where what an editor sub-page edits is listed, which leaving the editor returns to; null off one. */
export function editorListSection(pathname: string): string | null {
  const [page, kind] = settingsPathParts(pathname);
  // A recurring rule is listed in the Recurring tasks automation.
  if (page === "automations" && kind === "recurring") return RECURRING_LIST;
  if (page === "automations" && kind === "custom") return "automations";
  if (page === "appearance" && kind === "card") return CARD_SETTING;
  return null;
}
export const RECURRING_LIST = `sail.automations.${SAIL_RECURRING}`;

/** Appearance's row for the task card, whose button opens its editor. */
export const CARD_SETTING = "board.appearance.card";

/** Whether a settings path is an editor sub-page (`/settings/automations/custom/new`) rather than a page. */
export const isEditorPath = (pathname: string): boolean => editorListSection(pathname) !== null;

/** The top bar's crumbs: the heading, the page, then the editor open on a sub-page. */
export function settingsCrumbs(page: SettingsPageId, editor: string | null): string[] {
  return [groupOfPage(page).label, settingsPage(page).label, ...(editor ? [editor] : [])];
}

export interface SettingsPaletteEntry {
  /** The settings target: a page or a section id. */
  target: string;
  page: SettingsPageId;
  title: string;
  searchTerms: string[];
  /** Pages always show; sections only once the user types, so the root list stays short. */
  isPage: boolean;
}

/** "Settings: <page>" and "Settings: <section>" for the command palette. */
export function settingsPaletteEntries(): SettingsPaletteEntry[] {
  // Keybindings has sections named after pages (General, Tasks): those say where they are.
  const pageLabels = new Set(SETTINGS_PAGES.map((page) => page.label));
  return SETTINGS_GROUPS.flatMap((group) =>
    group.pages.flatMap((page) => [
      {
        target: page.id,
        page: page.id,
        title: `Settings: ${page.label}`,
        searchTerms: [
          "preferences",
          group.label,
          ...page.sections.flatMap((s) => (s.label === page.label ? s.keywords : [s.label])),
        ],
        isPage: true,
      },
      // A section named like its page is what the page is about: the page's entry covers it.
      ...page.sections
        .filter((entry) => entry.label !== page.label)
        .map((entry) => ({
          target: entry.id,
          page: page.id,
          title: `Settings: ${pageLabels.has(entry.label) ? `${page.label} › ` : ""}${entry.label}`,
          searchTerms: ["preferences", group.label, page.label, ...entry.keywords],
          isPage: false,
        })),
    ]),
  );
}

/**
 * The project a move to `page` keeps when it isn't told one. Only the Projects page has a project: opened from elsewhere
 * it shows the first, and a move within it keeps the one it shows. (The run history's `?project=` is its own filter.)
 */
export const projectKept = (
  page: SettingsPageId,
  { pathname, search }: { pathname: string; search: { project?: string } },
): string | undefined => (isScopedPage(page) && pageOfPath(pathname) === page ? search.project : undefined);
