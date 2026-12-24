// The settings index: every page, section and row of Settings with the words people search for it by, and where it
// lives. Settings search matches over it, and the settings "Ask" puts it in its prompt, so it stays plain data. Pages
// and sections come from `SETTINGS_GROUPS` and the rows that are generated (notification kinds, model tiers) from
// their contracts; the rest are listed here by hand, which `settingsIndex.logic.test.ts` checks against
// the ids the components render, so a row added without an entry fails a test.
import {
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  BRAND,
  DEFAULT_KEYBINDINGS,
  KeybindingCommand,
  MODEL_TIERS,
  NOTIFICATION_KINDS,
  OFFERED_PROVIDERS,
  OPERATIONS,
  PROVIDERS,
} from "@repo/contracts";
import { OPERATION_DESCRIPTIONS, OPERATION_GROUPS, operationTarget } from "~/components/models/operations.logic";
import { keybindingSectionId } from "../keybindings.logic";
import { SETTINGS_GROUPS, sectionOf, type SettingsPageId, type SettingsSectionDef } from "./settingsNav.logic";

export interface SettingsIndexEntry {
  /** The settings target: what `useOpenSettings` takes, and the element id on the page. */
  id: string;
  /** A page or one of its sections, a titled card inside one, or a single setting. */
  kind: "section" | "card" | "row";
  title: string;
  description: string;
  /** Extra words that find it: other names for the thing, or for what it does. */
  keywords: ReadonlyArray<string>;
  /** The page that shows it, and the heading the page is under. */
  page: SettingsPageId;
  pageLabel: string;
  groupLabel: string;
  /** The section of the page it sits in; the page's own id for a page. */
  sectionId: string;
  sectionLabel: string;
  /** The folded section that has to be opened to see it, when it is inside one. */
  foldedIn: string | null;
}

type Draft = Pick<SettingsIndexEntry, "id" | "title" | "description" | "keywords"> &
  Partial<Pick<SettingsIndexEntry, "kind" | "foldedIn">>;

const draft = (id: string, title: string, description: string, keywords: ReadonlyArray<string> = []): Draft => ({
  id,
  title,
  description,
  keywords,
});

/**
 * Cards and rows whose ids can't be listed: one per repository the server's GitHub App is asked about, one per custom
 * model, one per custom hand-off, one per ticket system and a project's folder on each machine. A row may use one of
 * these prefixes without an entry of its own.
 */
export const DYNAMIC_ROW_PREFIXES: ReadonlyArray<string> = [
  "integrations.github.repo-",
  "agents.models.custom.",
  "agents.handoffs.",
  "integrations.tickets.system-",
  "project.general.machine-folder.",
  "agents.providers.machine-",
  "agents.skills.skill-",
  "agents.skills.machine-",
];

/** Orchestrate's row in the Sail list, which opens its detail. */
const ORCHESTRATE_ID = "sail.automations.orchestrate";

/** Titles and descriptions of the built-in automations, as the server defines them (a test compares the titles). */
export const AUTOMATION_ENTRIES: ReadonlyArray<{
  key: string;
  title: string;
  description: string;
}> = [
  {
    key: SAIL_START_PLANNED,
    title: "Start planned tasks",
    description:
      "Starts an agent on each Planned task whose Sail flag is On, once it has a plan and nothing blocks it.",
  },
  {
    key: SAIL_REVIEW_PRS,
    title: "Review PRs",
    description: "Reviews pull requests linked to tasks and posts the review on GitHub as comments.",
  },
  {
    key: SAIL_FIX_PRS,
    title: "Fix PRs",
    description: "Fixes linked pull requests when checks fail, they conflict, a reviewer asks for changes or comments.",
  },
  {
    key: "auto_archive",
    title: "Auto-archive Done",
    description: "Archives tasks that have been in Done for more than the set number of days, and finished epics.",
  },
];

const WRITTEN: ReadonlyArray<Draft> = [
  // Appearance
  draft(
    "board.appearance.theme",
    "Colors & themes",
    `Follow the system or pick light or dark, and pick a theme: ${BRAND.name}, Firefly, Tide, T3 Code, Grove, Ocean, Ember or Iris, for both appearances or one.`,
    [
      "dark mode",
      "light mode",
      "colour",
      "color",
      "palette",
      "theme",
      "firefly",
      "tide",
      "t3 code",
      "grove",
      "ocean",
      "ember",
      "iris",
    ],
  ),
  draft(
    "board.appearance.contrast",
    "Contrast",
    "Fades text and borders toward their background below 100%, and strengthens them above it.",
    ["accessibility", "readability", "legibility", "borders"],
  ),
  draft(
    "board.appearance.glass-opacity",
    "Glass opacity",
    "How see-through menus, dialogs and popovers are. 100% makes them solid and turns the blur off.",
    ["transparency", "blur", "translucent", "frosted"],
  ),
  draft(
    "board.appearance.panel-animations",
    "Panel animations",
    "How fast the sidebar opens and closes and the task panel opens. 0 ms turns the animation off.",
    ["motion", "speed", "transition", "duration", "reduced motion"],
  ),
  draft(
    "board.appearance.snapshot-motion",
    "Smooth board motion",
    "Move the board's cards as snapshots while the sidebar or task panel slides, instead of laying the board out every frame.",
    ["motion", "smooth", "frame rate", "refresh rate", "performance", "lag", "jank", "view transition"],
  ),
  draft(
    "board.appearance.window-zoom",
    "Zoom windows from their source",
    "Grow the task window out of the task's card or the side panel, and shrink it back when it closes. Off, it fades in place.",
    ["motion", "animation", "zoom", "task window", "expand", "grow", "shrink", "fade"],
  ),
  draft(
    "board.appearance.interface-font",
    "Interface font",
    "The font and size for everything outside code. The size scales the whole board.",
    ["typography", "typeface", "font size", "text size", "zoom", "scale"],
  ),
  draft(
    "board.appearance.mono-font",
    "Monospace font",
    "The font for code, ids and keyboard shortcuts. Only monospaced fonts are accepted.",
    ["typography", "typeface", "code font", "fixed width"],
  ),
  draft("board.appearance.banner", "Sidebar banner", "The art behind the name in the top-left corner.", [
    "image",
    "logo",
    "header",
    "firefly",
  ]),
  draft(
    "board.appearance.priority-lane",
    "Priority lane",
    "Gathers the tasks marked as priority, from every project, in a lane above the projects. Off, they stay in their own lanes.",
    ["star", "urgent", "pinned", "top", "hide"],
  ),
  draft(
    "board.appearance.pinned-lane-height",
    "Pinned lane height",
    "The most of the window the priority lane takes while it is pinned and the board is scrolled. It scrolls inside itself past that.",
    ["pin", "sticky", "priority", "max height", "small", "medium", "large", "size"],
  ),
  draft(
    "board.appearance.scroll-to-task",
    "Scroll to a task when opening it",
    "Opening a task from search, a link or a notification slides the board to its card. Off, only the panel opens.",
    ["jump", "find", "locate", "animation", "motion", "position"],
  ),
  draft(
    "board.appearance.side-nav",
    "Open the task's side nav on hover",
    "Pointing at the strip of section icons beside a task opens it into a named list. Off, each icon has a tooltip. The strip itself is switched off in Customize sections.",
    ["sections", "jump", "navigation", "icons", "sidebar", "task panel", "tooltip", "menu"],
  ),
  // General › Notifications
  draft(
    "board.notifications.popups",
    "Pop-ups",
    "An alert when something needs you and the board isn't in front of you. The inbox behind the bell keeps all of them.",
    ["notifications", "alerts", "permission", "desktop"],
  ),
  draft(
    "board.notifications.mute-quiet-hours",
    "Mute during quiet hours",
    "No pop-up while quiet hours are on; they still land in the inbox.",
    ["silence", "do not disturb", "night"],
  ),
  // Cortex › Time zone
  draft(
    "board.time-zone.zone",
    "Time zone, for every board",
    "The clock of every board on this server: automations' schedules, Orchestrate's checks, recurring tasks, muted pop-ups, daily limits and the days in Stats. A machine's own quiet hours and caps go by its own clock.",
    ["timezone", "time zone", "clock", "utc", "gmt", "local time", "schedule", "hour", "travel", "summer time"],
  ),
  // General › Desktop app (only in the desktop shell)
  draft(
    "board.desktop.board",
    "Board on screen",
    "The board the desktop app shows, from this computer or from Cortex. The tray has the same list.",
    ["switch board", "cortex", "cloud", "this computer", "local", "boards", "which board"],
  ),
  draft(
    "board.desktop.cortex",
    "Cortex",
    "The address of your Cortex, the board in the cloud, and signing the desktop app in to it through your browser.",
    ["cortex", "cloud", "server", "address", "url", "sign in", "sign out", "passkey", "remote board"],
  ),
  draft(
    "board.desktop.version",
    "Version",
    "The desktop app's version, and its updates from the project's GitHub releases: check now, restart to update, release notes.",
    ["update", "updates", "upgrade", "check for updates", "restart to update", "release notes", "download"],
  ),
  draft(
    "board.desktop.auto-check",
    "Check for updates automatically",
    "Checks an hour apart and downloads new versions in the background. Nothing installs until you restart.",
    ["auto-update", "automatic updates", "background", "tray"],
  ),
  draft(
    "board.desktop.insiders",
    "Get Insiders updates",
    "Also takes pre-releases of the desktop app, to try a version before everyone else gets it.",
    ["insiders", "pre-release", "prerelease", "beta", "rc", "release candidate", "early access", "channel"],
  ),
  draft(
    "board.desktop.release-notes",
    "Release notes",
    "What each version of the desktop app brought, newest first, from the project's GitHub releases.",
    ["release notes", "changelog", "what's new", "whats new", "history", "versions"],
  ),
  draft(
    "board.desktop.show-release-notes",
    "Show release notes after updating",
    "Opens the release notes on the first launch of a new version.",
    ["release notes", "what's new", "after update", "changelog"],
  ),
  // Backups; Projects › Archived projects; Tasks › Recently deleted
  draft(
    "board.data.backup",
    "Backup",
    "Copies the board to the server's bucket, and to a GitHub repository of yours.",
    ["git", "export", "restore", "import"],
  ),
  draft(
    "board.data.backup-none",
    "Backup missing",
    "Shown when the server has neither a bucket nor a GitHub repository.",
    ["backup", "warning", "none", "lost"],
  ),
  draft(
    "board.data.backup-bucket",
    "Bucket",
    "Whether the database and pasted images are copied to the server's bucket.",
    ["backup", "s3", "litestream", "images", "storage", "railway", "status"],
  ),
  draft(
    "board.data.backup-github",
    "GitHub backup",
    "Backs the board up to a private repository of yours: connect it, replace its key, or disconnect it.",
    ["backup", "deploy key", "ssh", "repository", "connect", "disconnect", "public"],
  ),
  draft(
    "board.data.machine-name",
    "Machine name",
    "This machine's folder in the backup repo, so several machines can share one repo. Blank uses the host name.",
    ["backup", "machine", "computer", "host name", "folder", "rename"],
  ),
  draft(
    "board.data.backup-interval",
    "Backup interval",
    "How often to check for changes. A run with nothing new makes no commit.",
    ["every", "backup", "frequency", "schedule"],
  ),
  draft("board.data.backup-last", "Last backup", "When the board was last backed up, or the error if it failed.", [
    "backup",
    "status",
    "failed",
  ]),
  draft("board.data.backup-restore", "Restore", "Bring back tasks, or the whole board, from any backup commit.", [
    "backup",
    "restore",
    "undo",
    "deleted",
  ]),
  draft(
    "board.data.backup-move-tasks",
    "Tasks from another machine",
    "Move or copy tasks from another machine that backs up to the same repo.",
    ["move", "copy", "transfer", "machine", "laptop", "desktop", "import"],
  ),
  draft(
    "board.data.archived-projects",
    "Archived projects",
    "Archiving a project hides its lane; it can be restored here.",
    ["restore", "unarchive", "hidden", "lane"],
  ),
  draft("board.data.recently-deleted", "Recently deleted", "Deleted tasks wait here, restorable, until they expire.", [
    "trash",
    "restore",
    "undelete",
    "bin",
    "delete now",
    "purge",
  ]),
  draft(
    "board.data.trash-retention",
    "Keep deleted tasks for",
    "How many days a deleted task stays in the trash before it is removed for good.",
    ["trash", "retention", "days", "expire"],
  ),
  // Tasks › Templates; Source control & issues › Issue import
  draft(
    "tasks.new-tasks.templates",
    "Templates",
    "Starting points for new tasks: title, description, labels and plan.",
    ["task templates", "bug", "spike", "feature", "placeholders"],
  ),
  draft(
    "tasks.new-tasks.issue-import",
    "Issue import",
    "Paste a ticket key or URL, or a GitHub issue or milestone URL, as a new task's title and an agent fills it in.",
    ["ticket", "github issue", "milestone", "import", "claude"],
  ),
  draft(
    "tasks.new-tasks.import-enabled",
    "Fill in imported tasks",
    "An agent on one of your machines fills in a pasted ticket's or GitHub issue's title, description and labels.",
    ["issue import", "ticket", "github issue", "machine", "autofill"],
  ),
  draft("tasks.new-tasks.import-budget", "Budget per import", "The most one import may spend, in US dollars.", [
    "issue import",
    "cost",
    "spend",
    "dollars",
    "limit",
  ]),
  // Tasks › Planning
  draft(
    "tasks.planning.skill",
    "Planning skill",
    "What a session started with Plan tasks… follows to plan the picked tasks with you. A project can pick one of its own under Projects.",
    ["plan tasks", "bulk planning", "planner", "prompt", "skill"],
  ),
  // Tasks › Review
  draft(
    "tasks.review.before-pr",
    "Review before the PR",
    "When an agent moves a task to Review, it runs a review loop with a fresh reviewer subagent and fixes what it finds before opening the pull request.",
    ["local review", "auto review", "reviewer", "subagent", "pull request"],
  ),
  draft(
    "tasks.review.skill",
    "Review skill",
    "What the reviewer follows: the built-in skill, one of the board's skills or one a machine has. A project can pick its own under Projects.",
    ["local review", "reviewer", "prompt", "skill"],
  ),
  draft(
    "tasks.review.rounds",
    "Review rounds",
    "The agent stops after this many rounds; open blocking or major findings then flag the card.",
    ["rounds", "local review", "limit", "findings", "max rounds"],
  ),
  draft(
    "tasks.review.board-reviewer",
    "Board reviewer",
    "When no agent reviews a round, the board runs an agent headless and read-only to review it, on the machine the task runs on.",
    ["local review", "headless", "claude", "codex", "fallback", "automatic"],
  ),
  draft("tasks.review.budget", "Budget per review", "The most one board review may spend, in US dollars.", [
    "board reviewer",
    "cost",
    "spend",
    "dollars",
    "limit",
  ]),
  // Automations
  draft(
    "sail.automations.pause-sail",
    "Pause Sail",
    "Stops every new Sail run, whatever the switches say. Runs already going finish. A backup restore never lifts it.",
    ["stop", "halt", "disable", "kill switch", "resume"],
  ),
  draft(
    "sail.automations.needs-you",
    "Needs you",
    "Failed runs to retry or dismiss, automations and changes agents proposed, and automations missing a tool or variable.",
    ["failed", "retry", "dismiss", "proposals", "review", "attention"],
  ),
  // Agent controls
  draft(
    "sail.limits.spending",
    "Spending & timing",
    "How many agent runs Sail has open at once, its daily caps on runs and spend, and its quiet hours.",
    ["limits", "caps", "budget", "concurrency"],
  ),
  draft(
    "sail.limits.agent-defaults",
    "Defaults for agent runs",
    "Where Sail's agents run, their budget and timeout, and T3 Code access. Each automation can override them; models are set on the Models page.",
    ["runner", "budget", "timeout", "headless", "t3 code", "defaults"],
  ),
  draft("sail.limits.advanced", "Advanced", "Preview everything, and how long a finished run's worktree is kept.", [
    "dry run",
    "preview",
    "simulate",
  ]),
  draft(
    "sail.limits.preview-everything",
    "Preview everything",
    "Every automation records what it would do as a run marked Preview and does nothing. To try one automation, set its own Mode to Preview instead.",
    ["dry run", "preview", "simulate", "test", "watch", "skipped"],
  ),
  draft(
    "sail.limits.max-concurrent",
    "Agent runs at once",
    "How many of Sail's agent runs can be open at once. Not a limit on your machine. Counts runs Sail has open. A T3 thread Sail started counts only against Start planned, while it is working; threads you start yourself never count.",
    ["concurrency", "parallel", "limit", "simultaneous"],
  ),
  draft(
    "sail.limits.daily-run-cap",
    "Daily run cap",
    "The most agent runs to start per day (local time where they run). Leave empty for no cap.",
    ["limit", "per day", "maximum", "runs"],
  ),
  draft(
    "sail.limits.daily-spend-cap",
    "Daily spend cap",
    "No more agent runs start once today's runs have cost this much. Leave empty for no cap.",
    ["budget", "limit", "cost", "dollars", "money"],
  ),
  draft(
    "sail.limits.quiet-hours",
    "Quiet hours",
    "No agent runs start in this window (local time where they run, and it may cross midnight). Automations that only change the board still run.",
    ["night", "schedule", "time window", "sleep", "off hours"],
  ),
  draft(
    "sail.limits.runner",
    "Where agents run",
    "Auto: a T3 Code thread when T3 Code is connected, else a headless CLI in a worktree. Each automation can override it.",
    ["runner", "headless", "t3 code", "auto", "cli"],
  ),
  draft(
    "sail.limits.budget",
    "Budget per headless run",
    "The most a headless Claude Code run may spend. Each automation can override it.",
    ["cost", "dollars", "money", "max budget", "headless"],
  ),
  draft(
    "sail.limits.timeout",
    "Timeout per headless run",
    "A headless run still going after this long is stopped. Each automation can override it.",
    ["time limit", "minutes", "stop", "headless"],
  ),
  draft(
    "sail.limits.t3-access",
    "T3 Code access",
    "The most access a T3 Code thread Sail starts gets, never more than T3 Code's own default.",
    ["runtime mode", "permissions", "approval", "full access"],
  ),
  draft(
    "sail.limits.worktree-retention",
    "Worktree retention",
    "How long a finished headless run's worktree is kept when its PR hasn't merged.",
    ["cleanup", "delete", "days", "git worktree", "disk"],
  ),
  draft(
    "sail.limits.variables",
    "Variables",
    "Values custom automations read in every project, which a project can override.",
    ["vars", "parameters", "jira key", "project name", "custom automations"],
  ),
  draft(
    "sail.limits.variables.list",
    "Automation variables",
    "Values custom automations read as {{vars.name}}, an environment variable or vars on stdin. An automation that needs one doesn't run in a project where it has no value. Not for secrets.",
    ["vars", "parameters", "environment variable", "stdin", "{{vars", "project", "per project", "override"],
  ),
  // Providers
  draft(
    "agents.providers.t3-code.open-links-in",
    "Open thread links in",
    "Where “Open in T3 Code” goes. The other target stays in the link's menu.",
    ["desktop app", "browser", "deep link"],
  ),
  draft(
    "agents.providers.t3-code.agent-threads",
    "Let agents start threads",
    "An agent orchestrating an epic may start its tasks in new T3 threads and message them in your name.",
    ["epic", "orchestrator", "subagent", "worktree", "permission"],
  ),
  draft(
    "agents.providers.own-mcp",
    "Your own MCP servers",
    "The provider whose MCP servers ticket imports and automations with such tools run through. The board never installs one: set it up in that CLI on each machine.",
    ["mcp", "mcp server", "ticket import", "jira", "tool slot", "own servers", "which provider"],
  ),
  draft(
    "agents.providers.machines",
    "Providers on each machine",
    "What each machine has of the providers switched on: each CLI's version and path, the board's MCP server in it, its models and your own MCP servers, as the machine last said. Rescan asks again.",
    ["machine", "fleet", "rescan", "version", "installed", "cli path", "offline", "last report", "this computer"],
  ),
  // Skills
  draft(
    "agents.skills.library",
    "The board's skills",
    "The skills every machine gets: the built-ins, yours and those automations brought. Add one by pasting or picking a SKILL.md, and switch one off or give it its own text on a machine.",
    ["skill", "skill.md", "add skill", "built-in", "automation skill", "off", "override", "own text", "machine"],
  ),
  draft(
    "agents.skills.machines",
    "Skills on each machine",
    "Whether each machine has the board's skills as they are now, a copy changed there by hand, and Sync now. Overwrite puts the board's text over a changed copy.",
    ["skill sync", "sync now", "overwrite", "differs", "up to date", "machine", "fleet"],
  ),
  draft(
    "agents.skills.snippet",
    "For agents without skills",
    "The AGENTS.md snippet to copy for an agent that reads no skills.",
    ["agents.md", "snippet", "copy", "instructions"],
  ),
  // Source control & issues › GitHub, Ticket systems
  draft(
    "integrations.github.gh",
    "GitHub CLI (gh)",
    "The account this computer's gh is signed in with, which reads and merges pull requests while no GitHub App is connected.",
    ["gh", "gh auth login", "account", "sign in", "signed out", "rate limit", "token", "merge"],
  ),
  draft(
    "integrations.github.app",
    "GitHub App",
    "The server's own GitHub App, which reads and merges pull requests. Connect it, see the repositories it reaches, or disconnect it from every board.",
    ["connect github", "disconnect", "install", "repositories", "app", "merge", "manifest", "cortex", "cloud"],
  ),
  draft(
    "integrations.github.poll-prs",
    "Poll PR status",
    "Refresh state, checks and reviews of GitHub PR links every 2 minutes.",
    ["pull requests", "refresh", "checks", "enterprise", "polling"],
  ),
  draft(
    "integrations.tickets.status",
    "Ticket systems",
    "The issue trackers whose keys and URLs become links, and whose tickets can be imported as tasks.",
    ["jira", "linear", "issue key", "ticket", "link template", "key pattern", "import tools", "preset"],
  ),
  // Cortex › Fleet
  draft("server.fleet.list", "Fleet", "The computers the server runs tasks on, for every board.", [
    "machines",
    "remote machine",
    "runner",
    "tailscale",
    "add machine",
    "join code",
    "logins",
    "update",
    "works for",
    "boards",
    "limits per board",
    "quiet hours",
  ]),
  draft("server.fleet.add", "Add machine", "Join a computer to the server with a code.", [
    "join",
    "join code",
    "connect a machine",
    "new machine",
    "laptop",
    "credential",
    "wiped",
    "reinstalled",
    "replace",
  ]),
  draft(
    "server.fleet.this-computer",
    "Use this computer",
    "Let this board run tasks on the computer this app runs on, with its runner. The app asks you first.",
    ["desktop app", "this computer", "runner", "join", "cortex", "laptop"],
  ),
  // Sign-in & devices
  draft(
    "server.devices.sign-in",
    "Sign-in",
    "How you sign in to this server: passkeys, Tailscale, OpenID Connect, WorkOS or this computer. With passkeys, add, rename or revoke them here.",
    ["passkey", "passkeys", "security key", "tailscale", "oidc", "openid connect", "workos", "log in", "login"],
  ),
  draft(
    "server.devices.list",
    "Devices",
    "The browsers you are signed in with and your agents. Rename one, or revoke its access. Machines are in the Fleet.",
    ["browsers", "apps", "agents", "machines", "credentials", "tokens", "revoke", "last used", "lost laptop", "stolen"],
  ),
  draft(
    "server.devices.add",
    "Add an agent",
    "Connect an agent app with a credential of its own, which opens every board on this server.",
    ["connect an agent", "claude code", "codex", "antigravity", "mcp", "token", "credential", "bearer"],
  ),
  draft(
    "server.devices.sign-out-others",
    "Sign out all other browsers",
    "Ends every other browser's session at once. Agents and machines stay connected.",
    ["log out", "sign out everywhere", "sessions", "signed in"],
  ),
  // Cortex › Move server
  draft(
    "server.fleet.always-on",
    "Put your server on an always-on machine",
    "When your server runs on this computer and a machine that could run it has joined: move it there.",
    ["always on", "move server", "sleep", "another machine", "migrate"],
  ),
  draft(
    "server.moves.move",
    "Move this server",
    "Every board, with its devices and machines, to a machine that joined it or to an empty Cortex you installed. Your machines follow it.",
    ["migrate", "always on", "another machine", "new host", "tailscale", "passkey", "transfer", "copy"],
  ),
  draft(
    "server.moves.progress",
    "Server move",
    "Where a move of the whole server stands, with Cancel, Finish and Roll back once it is on the new host.",
    ["moving", "progress", "cancel", "retry", "failed", "finish", "roll back", "rollback", "verify"],
  ),
  draft(
    "server.moves.arrived",
    "Moved here",
    "On the host the server moved to: Move back for a week, then delete the copy it left.",
    ["move back", "undo", "old copy", "delete", "week"],
  ),
  draft(
    "server.moves.moved-away",
    "Moved away",
    "On the server that moved: where it went, and how long this copy stays.",
    ["moved", "archived", "read-only", "new address"],
  ),
  // Boards
  draft(
    "server.boards.list",
    "Boards",
    "Every board on this server, with where it is stored, its tasks and when it was last used. Open, rename, archive or delete one.",
    [
      "switch",
      "rename",
      "colour",
      "color",
      "folder",
      "data dir",
      "stored",
      "archived",
      "read-only",
      "last used",
      "restore",
      "unarchive",
      "remove",
    ],
  ),
  draft(
    "server.boards.new",
    "New board",
    "Make another board with its own projects, tasks, settings and Sail, such as one for personal things.",
    ["add", "create", "another", "second", "personal", "work", "separate"],
  ),
  draft(
    "server.boards.old",
    "Boards from before Cortex",
    "The boards of the board server this computer ran before Cortex, read from its folder: bring them in with all their history.",
    ["cortex", "migrate", "migration", "upgrade", "old board", "local board", "history", "data folder", "bring in"],
  ),
  draft(
    "server.boards.old-bring",
    "Bring in the old boards",
    "Builds every board of the old folder here with its history, Sail paused. The folder is only read.",
    ["cortex", "migrate", "upgrade", "bring them in", "all boards", "history", "sail runs", "notifications"],
  ),
  draft(
    "server.boards.old-brought",
    "Brought in",
    "What came from the old folder, board by board, the machines to connect again, Remove the old folder, and Dismiss once it is gone.",
    ["migrated", "machines", "connect", "worktrees", "remove old folder", "delete", "old data", "dismiss", "hide"],
  ),
  draft(
    "server.boards.files",
    "Board files",
    "Export boards to a file, and import one exported from another Cortex or from the board server you ran before.",
    ["export", "import", "file", "download", "upload", "migrate", "copy", "transfer", "backup"],
  ),
  draft(
    "server.boards.export",
    "Export",
    "Download a board, or every board, with all its history and images, as a file to import into another Cortex.",
    ["export", "download", "file", "boards file", "transfer", "copy"],
  ),
  draft(
    "server.boards.import",
    "Import a board file",
    "Upload a board file and build its boards here, with their history. Sail is paused on each.",
    ["import", "upload", "file", "boards file", "migrate", "restore", "transfer"],
  ),
  // Models › Model prices
  draft(
    "integrations.model-prices.fetch",
    "Fetch prices from LiteLLM",
    "Download LiteLLM's model price list once a day for usage cost estimates. Off, estimates use the board's built-in prices.",
    ["litellm", "cost", "pricing", "price list", "estimate", "network", "offline", "download"],
  ),
  draft(
    "integrations.model-prices.refresh",
    "Prices in use",
    "Which prices usage estimates use and when they were fetched, with Refresh now.",
    ["refresh", "update prices", "fetch now", "litellm", "built-in"],
  ),
  // Projects
  draft("project.general.name", "Project name", "Shown on the lane header and in the sidebar.", [
    "rename",
    "title",
    "lane",
  ]),
  draft("project.general.icon", "Project icon", "A custom icon, or automatic from the project name.", [
    "icon",
    "favicon",
    "image",
    "logo",
    "avatar",
  ]),
  draft(
    "project.general.on-machine",
    "Folder on a machine",
    "The machine and folder a project with no repository is known by, and where its work runs.",
    ["machine", "folder", "no repository", "no remote", "path", "re-point", "removed machine"],
  ),
  draft("project.general.repository", "Repository", "The address agents match the project by and machines clone.", [
    "git",
    "remote",
    "github",
    "clone",
    "address",
    "url",
  ]),
  draft(
    "project.general.run-on",
    "Runs on",
    "Where this project's tasks run unless a task picks another machine. Tasks that have started stay where they are.",
    ["machine", "remote", "runner", "default machine", "where it runs"],
  ),
  draft(
    "project.checks.enabled",
    "Run the project's checks",
    "Checks of what the project needs on each machine (a pnpm or Node version), proposed by an agent reading its checkout on a machine and run by the board.",
    ["checklist", "prerequisites", "propose", "verify step", "machine", "tools", "on", "off"],
  ),
  draft(
    "project.checks.list",
    "Project checks",
    "Each check the board runs on the project's machines: accept the agent's drafts, edit or add your own.",
    ["checklist", "accept", "draft", "pnpm", "node", "version", "add a check"],
  ),
  draft(
    "project.overrides.plan-skill",
    "Project's planning skill",
    "The skill a Plan tasks… session in this project follows instead of the board's: one of its folder's, or yours.",
    ["plan tasks", "planner", "skill", "per project", "override"],
  ),
  draft(
    "project.overrides.review-skill",
    "Project's review skill",
    "The skill the reviewer of this project's tasks follows instead of the board's.",
    ["local review", "reviewer", "skill", "per project", "override"],
  ),
  draft(
    "project.overrides.reviewer",
    "Project's reviewer model",
    "The model that reviews this project's tasks, for the reviewer subagent and the board reviewer, instead of the board's.",
    ["model", "reviewer", "board reviewer", "per project", "override"],
  ),
  draft(
    "project.danger-zone.archive",
    "Archive project",
    "Hides the lane and its tasks. Restore it any time under Archived projects.",
    ["hide", "remove", "restore"],
  ),
  draft(
    "project.danger-zone.move",
    "Move to another board",
    "Moves the project and all of its tasks to another board of this server, or to a new one.",
    ["move project", "board", "split", "personal", "transfer", "new board"],
  ),
  draft("project.danger-zone.delete", "Delete project", "Permanently deletes the project and all of its tasks.", [
    "remove",
    "destroy",
    "erase",
  ]),
];

/** Rows made from lists in the contracts, so a new notification kind or model tier is found without an entry here. */
function generated(): Draft[] {
  return [
    ...NOTIFICATION_KINDS.map(({ kind, label, description }) =>
      draft(`board.notifications.kind-${kind}`, label, description, ["pop-up", "notification", "alert"]),
    ),
    ...KeybindingCommand.options.map((command) =>
      draft(
        `${keybindingSectionId(DEFAULT_KEYBINDINGS[command].group)}.${command}`,
        DEFAULT_KEYBINDINGS[command].title,
        `The shortcut for this, and when it applies. Default ${DEFAULT_KEYBINDINGS[command].key}.`,
        ["keybinding", "shortcut", "hotkey", "key", "rebind", "when"],
      ),
    ),
    ...OFFERED_PROVIDERS.map((id) =>
      draft(
        `agents.providers.${id}`,
        PROVIDERS[id].label,
        `Switch ${PROVIDERS[id].label} on for the board's machines. ${PROVIDERS[id].blurb}`,
        ["provider", "switch on", "enable", "agent"],
      ),
    ),
    ...OFFERED_PROVIDERS.map((id) =>
      draft(
        `agents.providers.${id}.handoff-menus`,
        `Show ${PROVIDERS[id].label} in hand-off menus`,
        `Offer “${id === "t3-code" ? "New T3 Code thread" : `New ${PROVIDERS[id].label} session`}…” on tasks and lanes. Off hides it from the board's menus.`,
        ["hide", "show", "menu", "hand off", "handoff", "new thread", "new session", "disable", "start"],
      ),
    ),
    ...OFFERED_PROVIDERS.filter((id) => PROVIDERS[id].cli).map((id) =>
      draft(
        `agents.providers.${id}.cli-path`,
        `${PROVIDERS[id].label} CLI path`,
        `Where ${PROVIDERS[id].cli} is on each machine, and what that machine found: its version, the board's MCP server in it, its models. Empty runs ${PROVIDERS[id].cli} from the PATH there.`,
        ["executable", "binary", "path", "version", "installed", "machine", "mcp", "register", "rescan", "status"],
      ),
    ),
    draft(
      "agents.models.tiers.list",
      "Tiers",
      "What light, standard and deep mean for you: a description, and the model each provider starts a session on.",
      [
        "model tiers",
        "light",
        "standard",
        "deep",
        "suggested model",
        "claude",
        "effort",
        "rescan",
        "model list",
        "reasoning effort",
        "preferred provider",
      ],
    ),
    draft(
      "agents.models.custom.list",
      "Custom models",
      "Named models beyond the tiers, each with the task labels that pick it and the models each provider starts on.",
      ["custom model", "profile", "label", "codex", "override", "model per label", "automation model"],
    ),
    ...MODEL_TIERS.map(({ value, label, description }) =>
      draft(`agents.models.tiers.${value}`, `${label} model`, description, [
        "model tier",
        "suggested model",
        "t3 code model",
        "claude code model",
        "codex model",
        "--model",
        "--effort",
        "session model",
        "effort",
        "preferred",
      ]),
    ),
    ...OPERATION_GROUPS.map((group) =>
      draft(
        `agents.operations.${group.id}`,
        `${group.title} models`,
        `The model each of these runs on: ${group.operations.map((op) => OPERATIONS[op].label).join(", ")}.`,
        ["operation", "model", "inherit", "tier"],
      ),
    ),
    ...OPERATION_GROUPS.flatMap((group) =>
      group.operations.map((op) =>
        draft(operationTarget(op), `${OPERATIONS[op].label} model`, OPERATION_DESCRIPTIONS[op], [
          "model",
          "operation",
          "inherit",
          "tier",
          "custom model",
          "provider",
          "effort",
          "resolves to",
          group.title.toLowerCase(),
          ...(op === "reviewer" ? ["board reviewer"] : []),
        ]),
      ),
    ),
    ...AUTOMATION_ENTRIES.map(({ key, title, description }) =>
      draft(`sail.automations.${key}`, title, description, ["automation", "sail", "switch", "inherit", "on", "off"]),
    ),
    draft(
      ORCHESTRATE_ID,
      "Orchestrate",
      "Every few minutes, an agent looks over the project's work: nudges stalled threads, retries failed runs, merges ready tasks flagged for auto-merge, and flags what needs you.",
      ["automation", "sail", "switch", "babysit", "next check", "run now", "run history", "handover"],
    ),
    draft(
      "board.appearance.sail-countdown",
      "Sail countdown on lanes",
      "The lane's Sail pill counts down to Orchestrate's next check (Sail · 12m) while it is on in the project.",
      ["sail", "timer", "next run", "pill", "clock", "orchestrate"],
    ),
  ];
}

// Cards that name a thing the user would call a section: the entry says "card" so a row of the same name sorts first.
const CARD_IDS: ReadonlySet<string> = new Set([
  ORCHESTRATE_ID,
  "sail.limits.spending",
  "sail.limits.agent-defaults",
  "sail.limits.advanced",
  "agents.models.tiers.list",
  "agents.models.custom.list",
  "agents.skills.library",
  ...OPERATION_GROUPS.map((group) => `agents.operations.${group.id}`),
  "sail.limits.variables",
]);

/** Every page, section, card and row of Settings, in sidebar order. */
export function settingsIndex(): SettingsIndexEntry[] {
  const rows = new Map<SettingsSectionDef, Draft[]>();
  // What the index says of a section that is one card, whose id is the section's.
  const own = new Map<SettingsSectionDef, Draft>();
  for (const entry of [...WRITTEN, ...generated()]) {
    const section = sectionOf(entry.id);
    if (!section) throw new Error(`Settings index: ${entry.id} is not under a section`);
    if (entry.id === section.id) own.set(section, entry);
    else rows.set(section, [...(rows.get(section) ?? []), entry]);
  }
  return SETTINGS_GROUPS.flatMap((group) =>
    group.pages.flatMap((page) => {
      const onPage = { page: page.id, pageLabel: page.label, groupLabel: group.label, foldedIn: null };
      const entries = page.sections.flatMap((section): SettingsIndexEntry[] => {
        const inSection = { ...onPage, sectionId: section.id, sectionLabel: section.label };
        const written = own.get(section);
        return [
          {
            ...inSection,
            id: section.id,
            kind: "section",
            title: section.label,
            description: written?.description ?? `${page.label} settings`,
            keywords: [...section.keywords, ...(written?.keywords ?? [])],
          },
          ...(rows.get(section) ?? []).map((entry): SettingsIndexEntry => ({
            kind: CARD_IDS.has(entry.id) ? "card" : "row",
            ...inSection,
            ...entry,
          })),
        ];
      });
      // A section named like its page stands for the page; other pages get an entry of their own.
      if (page.sections.some((section) => section.label === page.label)) return entries;
      const itself: SettingsIndexEntry = {
        ...onPage,
        id: page.id,
        kind: "section",
        title: page.label,
        description: `${page.sections.map((section) => section.label).join(", ")}.`,
        keywords: [],
        sectionId: page.id,
        sectionLabel: page.label,
      };
      return [itself, ...entries];
    }),
  );
}

/** Whether an entry stands for its whole page: its own, or its section of the same name. */
export const isPageEntry = (entry: SettingsIndexEntry): boolean =>
  entry.kind === "section" && entry.sectionLabel === entry.pageLabel;

/** "Heading › Page": where an entry is, as shown under its title. */
export function settingsLocation(entry: SettingsIndexEntry): string {
  // A page itself is under its heading.
  return isPageEntry(entry) ? entry.groupLabel : `${entry.groupLabel} › ${entry.pageLabel}`;
}

/**
 * The entry that opens `id`: its own, or for a row the index doesn't list (one on a machine's card,
 * `agents.providers.machine-<id>.codex.cli-path`) the nearest entry it sits under, opened at `id`. Undefined when
 * nothing holds it.
 */
export function entryAt(
  entries: ReadonlyArray<SettingsIndexEntry>,
  id: string | undefined,
): SettingsIndexEntry | undefined {
  if (!id) return undefined;
  const own = entries.find((entry) => entry.id === id);
  if (own) return own;
  const holder = entries
    .filter((entry) => id.startsWith(`${entry.id}.`))
    .reduce<SettingsIndexEntry | undefined>(
      (best, entry) => (best && best.id.length >= entry.id.length ? best : entry),
      undefined,
    );
  return holder && { ...holder, id, kind: "row" };
}
