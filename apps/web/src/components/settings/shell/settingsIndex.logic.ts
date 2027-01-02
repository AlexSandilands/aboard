// The settings index: every page, section and row of Settings with the words people search for it by, and where it
// lives. Settings search matches over it, and the settings "Ask" puts it in its prompt, so it stays plain data. Pages
// and sections come from `SETTINGS_GROUPS` and the rows that are generated (notification switches, model tiers) from
// their contracts; the rest are listed here by hand. The ids components and links use come from here (`SettingId`), so a
// row added without an entry doesn't compile, and `settingsIndex.logic.test.ts` finds an entry whose row is gone.
import {
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_IMPROVE_TITLE,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  BoardOperationId,
  BRAND,
  DEFAULT_KEYBINDINGS,
  KeybindingCommand,
  MODEL_TIERS,
  NOTIFICATION_SWITCHES,
  OFFERED_PROVIDERS,
  OPERATIONS,
  PROVIDERS,
  PR_POLL_INTERVAL_MS,
  everyInterval,
  type NotificationSwitch,
} from "@repo/contracts";
import { OPERATION_DESCRIPTIONS, operationTarget } from "~/components/models/operations.logic";
import { keybindingSectionId } from "../keybindings.logic";
import {
  SETTINGS_GROUPS,
  sectionOf,
  type SettingsPageId,
  type SettingsSectionDef,
  type SettingsSectionId,
} from "./settingsNav.logic";

export interface SettingsIndexEntry {
  /** The settings target: what `useOpenSettings` takes, and the element id on the page. */
  id: SettingsTarget;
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
  /** What on the page it belongs to, where its title alone doesn't say: an automation's "Model". */
  within?: string;
}

type Draft<Id extends string = string> = { id: Id } & Pick<SettingsIndexEntry, "title" | "description" | "keywords"> &
  Partial<Pick<SettingsIndexEntry, "kind" | "foldedIn" | "within">>;

const draft = <Id extends string>(
  id: Id,
  title: string,
  description: string,
  keywords: ReadonlyArray<string> = [],
): Draft<Id> => ({ id, title, description, keywords });

/** Orchestrate's row in the Sail list, which opens its detail. */
const ORCHESTRATE_ID = "sail.automations.orchestrate";

/** Titles and descriptions of the built-in automations, as the server defines them. */
const AUTOMATION_ENTRIES = [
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
  {
    key: SAIL_IMPROVE,
    title: SAIL_IMPROVE_TITLE,
    description:
      "Every week, an agent looks back over the runs of the automations you choose and suggests changes to their prompts and skills.",
    // Its name until it became Dream.
    keywords: ["improve automations", "improvements", "suggested changes", "audit", "tidy", "dreaming"],
  },
] as const satisfies ReadonlyArray<{
  key: string;
  title: string;
  description: string;
  /** Extra words that find this one. */
  keywords?: ReadonlyArray<string>;
}>;

const WRITTEN = [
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
    "board.appearance.card",
    "Task card",
    "What a task card shows and where: drag its parts around, take them off or put them back.",
    [
      "customize",
      "layout",
      "fields",
      "hide",
      "reorder",
      "labels",
      "progress",
      "due date",
      "pull requests",
      "hand-off button",
      "space",
      "spacer",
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
    "Zoom the task window from its card",
    "Grow the task window out of the task's card or the side panel, and shrink it back when it closes. Off, it fades in place.",
    ["zoom windows from their source", "motion", "animation", "zoom", "expand", "grow", "shrink", "fade", "dock"],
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
    "board.appearance.pinned-lane-height",
    "Pinned priority lane height",
    "The most of the window the priority lane takes while it is pinned and the board is scrolled. It scrolls inside itself past that.",
    ["pinned lane height", "pin", "sticky", "max height", "small", "medium", "large", "size"],
  ),
  draft(
    "board.appearance.merge-on-cards",
    "Merge button on cards",
    "Shows Merge beside the pull request on a card in Review. Off, you merge it in the task. Fix in shows either way.",
    ["merge", "pull request", "PR", "GitHub", "card", "review", "button", "hide"],
  ),
  draft(
    "board.appearance.scroll-to-task",
    "Scroll to a task when opening it",
    "Opening a task from search, a link or a notification slides the board to its card. Off, only the panel opens.",
    ["jump", "find", "locate", "animation", "motion", "position"],
  ),
  // General › Setup
  draft(
    "board.setup.guide",
    "Setup guide",
    "Goes through connecting your agents, GitHub, your projects and Sail, one step at a time. It can be run again.",
    ["get started", "getting started", "onboarding", "first steps", "wizard", "tutorial", "install", "not set up"],
  ),
  draft(
    "board.setup.path",
    "Who starts your agents",
    "Whether you start your agents or Sail does, as chosen in the setup guide. Changing it asks only for what is missing.",
    ["setup guide", "path", "sail", "hands-off"],
  ),
  // General › Notifications
  draft(
    "board.notifications.popups",
    "Pop-ups",
    "Alerts on this device when the board isn't in front of you. Everything is behind the bell either way.",
    ["notifications", "alerts", "permission", "desktop", "browser", "allow", "blocked"],
  ),
  // Cortex › Time zone
  draft(
    "board.time-zone.zone",
    "Time zone",
    "The clock of every board on this server: automations' schedules, Orchestrate's checks, recurring tasks and the days in Stats.",
    ["timezone", "time zone", "clock", "utc", "gmt", "local time", "schedule", "hour", "travel", "summer time"],
  ),
  // General › Desktop app (only in the desktop shell)
  draft(
    "board.desktop.cortex",
    "Cortex",
    "The address of the Cortex this app opens, and signing the app in to one that asks for it.",
    ["cortex", "cloud", "server", "address", "url", "sign in", "sign out", "passkey", "remote board"],
  ),
  draft(
    "board.desktop.version",
    "Version",
    "The desktop app's version, and its updates from the project's GitHub releases: check now, restart to update, release notes.",
    [
      "update",
      "updates",
      "upgrade",
      "check for updates",
      "restart to update",
      "release notes",
      "changelog",
      "what's new",
      "download",
    ],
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
    "board.desktop.show-release-notes",
    "Show release notes after updating",
    "Opens the release notes on the first launch of a new version.",
    ["release notes", "what's new", "after update", "changelog"],
  ),
  // Backups; Projects › Archived projects; Tasks › Recently deleted
  draft("board.data.backup", "Backup", "Whether every board is backed up, when it last worked, and backing up now.", [
    "status",
    "last backup",
    "failed",
    "back up now",
    "git",
    "export",
    "import",
  ]),
  draft(
    "board.data.backup-bucket",
    "Storage bucket",
    "The copy of all of Cortex its host keeps, which brings a lost server back by itself.",
    ["backup", "s3", "litestream", "images", "railway", "status"],
  ),
  draft(
    "board.data.backup-github",
    "GitHub",
    "Saves every board to a private repository of yours: connect it, replace its key, or disconnect it.",
    ["backup", "deploy key", "ssh", "repository", "connect", "disconnect", "public"],
  ),
  draft(
    "board.data.backup-restore",
    "Restore",
    "Bring back a few tasks, or a whole board, from any earlier backup. Deleted boards too.",
    ["backup", "undo", "deleted", "bring back", "history", "earlier"],
  ),
  draft(
    "board.data.download-all",
    "Download everything",
    "Every board of the server in one file, with all its history, to keep yourself or add to another Cortex.",
    ["export", "download", "file", "boards file", "every board", "all boards", "copy", "transfer"],
  ),
  draft(
    "board.data.archived-projects",
    "Archived projects",
    "Archiving a project hides its lane. They are listed under your projects, each with Restore.",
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
  // Source control & issues › Importing issues
  draft(
    "tasks.new-tasks.issue-import",
    "Importing issues",
    "Paste a ticket key or URL, or a GitHub issue or milestone URL, as a new task's title and an agent fills it in.",
    ["ticket", "github issue", "milestone", "import", "claude"],
  ),
  draft(
    "tasks.new-tasks.import-enabled",
    "Fill in imported tasks",
    "Paste an issue's address as a new task, and an agent on one of your machines writes its title, description and labels.",
    ["issue import", "ticket", "github issue", "machine", "autofill"],
  ),
  // Tasks › Planning and review
  draft(
    "tasks.planning.skill",
    "Planning skill",
    "What a session started with Plan tasks… follows to plan the picked tasks with you. A project can pick one of its own under Projects.",
    ["plan tasks", "bulk planning", "planner", "prompt", "skill"],
  ),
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
    "Rounds",
    "The agent stops after this many rounds; open blocking or major findings then flag the card.",
    ["rounds", "local review", "limit", "findings", "max rounds"],
  ),
  draft(
    "tasks.review.board-reviewer",
    "Backup reviewer",
    "If no agent reviews a round, one is started just for that, read-only, on the machine the task runs on.",
    ["board reviewer", "local review", "headless", "claude", "codex", "fallback", "automatic"],
  ),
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
    "Failed runs to retry or dismiss, automations and changes agents proposed, and automations missing a tool or input.",
    ["failed", "retry", "dismiss", "proposals", "review", "attention"],
  ),
  // Agent controls
  draft(
    "sail.limits.max-concurrent",
    "Agents at once",
    "How many agents Sail may have going together, on each machine. Agents you start yourself don't count. A machine can have its own number, on the Cortex page.",
    ["agent runs at once", "concurrency", "parallel", "limit", "simultaneous"],
  ),
  draft(
    "sail.limits.runner",
    "Where agents run",
    "Auto uses a T3 Code thread when T3 Code is connected, and a background run when it isn't. Each automation can set its own.",
    ["runner", "headless", "background", "t3 code", "auto", "cli"],
  ),
  draft(
    "sail.limits.advanced",
    "Advanced agent controls",
    "The time limit of a background run and what a T3 Code thread may do, for automations that don't set their own.",
    ["defaults"],
  ),
  draft(
    "sail.limits.timeout",
    "Time limit",
    "A background run is stopped after this many minutes. Each automation can set its own.",
    ["timeout", "minutes", "stop", "headless", "background"],
  ),
  draft(
    "sail.limits.t3-access",
    "T3 Code access",
    "The most a T3 Code thread that Sail starts may do. Never more than T3 Code's own default.",
    ["runtime mode", "permissions", "approval", "full access"],
  ),
  // Providers
  draft(
    "agents.providers.t3-code.connection",
    "T3 Code app",
    "Whether T3 Code runs on each machine and is connected, and where to paste the pairing link it makes.",
    ["pairing link", "pair", "connect", "token", "machine"],
  ),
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
  // Skills
  draft(
    "agents.skills",
    "Skills",
    "The skills every machine gets: the built-ins, yours and those automations brought. Switch each on or off, edit or duplicate it, add one from a SKILL.md, and choose between the server's version and one changed on a machine.",
    [
      "built-in",
      "automation skill",
      "off",
      "duplicate",
      "used by",
      "keep that version",
      "up to date",
      "machine",
      "fleet",
    ],
  ),
  draft(
    "agents.skills.snippet",
    "For agents without skills",
    "The AGENTS.md snippet to copy for an agent that reads no skills.",
    ["agents.md", "snippet", "copy", "instructions"],
  ),
  // Source control & issues › GitHub, Issue trackers
  draft(
    "integrations.github.gh",
    "Using gh",
    "The account this computer's GitHub CLI (gh) is signed in with, which reads and merges pull requests while no GitHub App is connected.",
    ["github cli", "gh auth login", "account", "sign in", "signed out", "rate limit", "token", "merge"],
  ),
  draft(
    "integrations.github.app",
    "GitHub App",
    "The server's own GitHub App, which reads and merges pull requests. Connect it, see the repositories it reaches, or disconnect it from every board.",
    ["connect github", "disconnect", "install", "repositories", "app", "merge", "manifest", "cortex", "cloud"],
  ),
  draft(
    "integrations.github.logo",
    "Add the logo",
    "Download the logo for the server's GitHub App and open the app's page on GitHub, where it is uploaded by hand.",
    ["github app", "avatar", "picture", "icon", "blank", "bot"],
  ),
  draft(
    "integrations.github.poll-prs",
    "Keep pull requests up to date",
    `Checks the state, checks and reviews of linked pull requests every ${everyInterval(PR_POLL_INTERVAL_MS)}.`,
    ["poll pr status", "pull requests", "refresh", "checks", "enterprise", "polling"],
  ),
  draft(
    "integrations.tickets",
    "Issue trackers",
    "The trackers whose keys and addresses become links, and whose issues can be imported as tasks.",
    [
      "project keys",
      "url pattern",
      "import instructions",
      "jira",
      "linear",
      "issue key",
      "ticket",
      "link template",
      "key pattern",
      "import tools",
      "preset",
    ],
  ),
  // Cortex › Machines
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
    "Run agents on the computer this app runs on too. The app asks you before it joins.",
    ["desktop app", "this computer", "runner", "join", "cortex", "laptop"],
  ),
  // Sign-in & devices
  draft(
    "server.devices.sign-in",
    "Sign-in",
    "How you sign in to this server: passkeys, Tailscale, OpenID Connect or WorkOS. With passkeys, add, rename or remove them here.",
    ["passkey", "passkeys", "security key", "tailscale", "oidc", "openid connect", "workos", "log in", "login"],
  ),
  draft(
    "server.devices.list",
    "Where you're signed in",
    "The browsers and desktop apps you use Cortex in. Rename one, sign it out, or let it manage Cortex.",
    ["devices", "browsers", "phone", "can manage cortex", "allow", "permission", "last used", "lost laptop", "stolen"],
  ),
  draft(
    "server.devices.add",
    "Connected apps",
    "Assistants and scripts that use your boards for you. Add one with a key of its own, or disconnect it.",
    [
      "connect an agent",
      "agents",
      "claude code",
      "codex",
      "antigravity",
      "mcp",
      "token",
      "credential",
      "revoke",
      "key",
    ],
  ),
  draft(
    "server.devices.sign-out-others",
    "Sign out everywhere else",
    "Signs out every other browser and desktop app at once. Connected apps and machines stay connected.",
    ["log out", "sign out others", "sessions", "signed in"],
  ),
  // Cortex › Updates
  draft(
    "server.updates.version",
    "Version",
    "Cortex's version, whether a newer one is out, its release notes and how to update.",
    [
      "update",
      "update now",
      "check now",
      "upgrade",
      "new version",
      "release notes",
      "docker",
      "railway",
      "pre-release",
    ],
  ),
  draft(
    "server.updates.check",
    "Check for new versions",
    "Cortex asks GitHub at least once a day whether a newer version is out. It installs nothing by itself.",
    ["update", "upgrade", "automatic", "privacy", "network", "github"],
  ),
  // Cortex › Move server
  {
    ...draft(
      "server.moves.move",
      "To another machine or Cortex",
      "Every board, with its devices and machines, to a machine that joined it, such as one that is always on, or to an empty Cortex you installed. Your machines follow it.",
      [
        "move this server",
        "migrate",
        "always on",
        "another machine",
        "new host",
        "tailscale",
        "passkey",
        "transfer",
        "copy",
      ],
    ),
    within: "Move server",
  },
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
    "Every board on this server, with its tasks and when it was last used. Open, rename, download, archive or delete one.",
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
      "export",
      "download",
      "boards file",
      "copy",
      "transfer",
    ],
  ),
  draft(
    "server.boards.new",
    "New board",
    "Make another board with its own projects and tasks, such as one for personal things.",
    ["add", "create", "another", "second", "personal", "work", "separate"],
  ),
  draft(
    "server.boards.old",
    "Boards from before Cortex",
    "The boards of the board server this computer ran before Cortex: bring them in with all their history, then see what is left to do.",
    [
      "cortex",
      "migrate",
      "migration",
      "upgrade",
      "old board",
      "local board",
      "history",
      "data folder",
      "bring in",
      "machines",
      "worktrees",
      "remove old folder",
      "old data",
      "dismiss",
    ],
  ),
  draft(
    "server.boards.files",
    "Add from a file",
    "Add boards from a file of another Cortex, or of the board server you ran before, with all their history.",
    ["import", "upload", "file", "boards file", "migrate", "copy", "transfer", "restore"],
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
    "project.general.target-branch",
    "Target branch",
    "The branch this project's tasks start from and open their pull requests into, unless a task or its epic has one of its own.",
    ["base branch", "default branch", "develop", "release", "start from", "merge into", "pull request"],
  ),
  draft(
    "project.general.run-on",
    "Runs on",
    "Where this project's tasks run unless a task picks another: one machine, any, or several. Tasks that have started stay where they are.",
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
    "The model that reviews this project's tasks, for the reviewer and the backup reviewer, instead of the one under Tasks.",
    ["model", "reviewer", "board reviewer", "per project", "override"],
  ),
  draft(
    "project.danger-zone.archive",
    "Archive project",
    "Hides the lane and its tasks. Restore it any time under Archived, below your projects.",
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

/** What people call the things each switch covers. */
const NOTIFICATION_WORDS: Record<NotificationSwitch, ReadonlyArray<string>> = {
  needs_you: [
    "notification",
    "thread waiting",
    "session waiting",
    "review needs you",
    "suggested changes",
    "request",
    "tasks waiting to start",
    "approval",
  ],
  pull_requests: ["notification", "pr", "checks failing", "changes requested", "ready for approval", "ci"],
  sail_trouble: ["notification", "sail failed", "failed run", "gave up"],
  quiet: ["notification", "stale", "stuck", "24 h", "reminder", "in progress"],
  news: ["notification", "unblocked", "blocker finished", "sail updates"],
};

/** An operation's row as its page names it, and what it is the model of where that only says "Model". */
const OPERATION_ROWS: Record<BoardOperationId, { title: string; within?: string }> = {
  taskRun: { title: "Model", within: "Start planned tasks" },
  reviewer: { title: "Reviewer model" },
  boardReviewer: { title: "Backup reviewer model" },
  prReview: { title: "Model", within: "Review PRs" },
  prFix: { title: "Model", within: "Fix PRs" },
  orchestrate: { title: "Model", within: "Orchestrate" },
  improve: { title: "Model", within: SAIL_IMPROVE_TITLE },
  issueImport: { title: "Model", within: "Importing issues" },
};

/** Rows made from lists in the contracts, so a new notification switch or model tier is found without an entry here. */
function generated() {
  return [
    ...NOTIFICATION_SWITCHES.map(({ id, label, description }) =>
      draft(`board.notifications.group-${id}`, label, description, NOTIFICATION_WORDS[id]),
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
        `${PROVIDERS[id].label} command`,
        `Where ${PROVIDERS[id].cli} is on each machine, its version there and whether it's signed in. Empty runs ${PROVIDERS[id].cli} from the PATH there.`,
        [
          "cli path",
          "executable",
          "binary",
          "version",
          "installed",
          "machine",
          "sign in",
          "login",
          "rescan",
          "status",
          "offline",
        ],
      ),
    ),
    ...OFFERED_PROVIDERS.filter((id) => PROVIDERS[id].mcpArgs).map((id) =>
      draft(
        `agents.providers.${id}.mcp`,
        `Connect ${PROVIDERS[id].label} to the board`,
        `The board's MCP server and skills in ${PROVIDERS[id].label} on each machine, for the sessions you start yourself. Connect runs ${PROVIDERS[id].label}'s own command for it.`,
        ["mcp server", "board access", "register", "skills", "mcp add", "connect", "machine"],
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
      draft(`agents.models.tiers.${value}`, `${label} tier`, description, [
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
    ...BoardOperationId.options.map((op) => ({
      ...draft(operationTarget(op), OPERATION_ROWS[op].title, OPERATION_DESCRIPTIONS[op], [
        `${OPERATIONS[op].label} model`,
        "model",
        "operation",
        "inherit",
        "tier",
        "custom model",
        "provider",
        "effort",
        "resolves to",
      ]),
      ...(OPERATION_ROWS[op].within ? { within: OPERATION_ROWS[op].within } : {}),
    })),
    ...AUTOMATION_ENTRIES.map((entry) =>
      draft(`sail.automations.${entry.key}`, entry.title, entry.description, [
        "automation",
        "sail",
        "switch",
        "inherit",
        "on",
        "off",
        ...("keywords" in entry ? entry.keywords : []),
      ]),
    ),
    draft(
      ORCHESTRATE_ID,
      "Orchestrate",
      "Every few minutes, an agent looks over the project's work: nudges stalled threads, retries failed runs, lists pull requests that look ready to merge, and flags what needs you.",
      ["automation", "sail", "switch", "babysit", "next check", "run now", "run history", "handover"],
    ),
  ];
}

/** The cards and rows with an entry of their own. */
export type ListedSettingId = (typeof WRITTEN | ReturnType<typeof generated>)[number]["id"];

/** What has no entry: those whose ids can't be listed, one per repository, custom model, hand-off, automation, machine and so on. */
type UnlistedSettingId =
  | `agents.handoffs.${string}`
  | `agents.models.custom.${string}`
  | `agents.providers.machine-${string}`
  | `agents.skills.skill-${string}`
  | `integrations.github.repo-${string}`
  | `integrations.tickets.system-${string}`
  | `project.general.machine-folder.${string}`
  | `sail.automations.${string}`
  | `server.fleet.machine.${string}`
  // The hidden social network's, which search isn't to find.
  | "social"
  | "social.enabled"
  | "social.feed";

/**
 * The id of anything Settings shows, which is its element's id and what a link to it names. `<section>.settings` is the
 * card a section's rows sit in, which the section's own entry finds.
 */
export type SettingId = SettingsSectionId | ListedSettingId | UnlistedSettingId | `${SettingsSectionId}.settings`;
/** What `useOpenSettings` opens: a page, or something on one. */
export type SettingsTarget = SettingsPageId | SettingId;

// Cards that name a thing the user would call a section: the entry says "card" so a row of the same name sorts first.
const CARD_IDS: ReadonlySet<string> = new Set<ListedSettingId>([
  ORCHESTRATE_ID,
  "agents.models.tiers.list",
  "agents.models.custom.list",
]);

/** Every page, section, card and row of Settings, in sidebar order. */
export function settingsIndex(): SettingsIndexEntry[] {
  const rows = new Map<SettingsSectionDef, Draft<ListedSettingId>[]>();
  // What the index says of a section that is one card, whose id is the section's.
  const own = new Map<SettingsSectionDef, Draft<ListedSettingId>>();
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

/** "Heading › Page", and what it belongs to on the page: where an entry is, as shown under its title. */
export function settingsLocation(entry: SettingsIndexEntry): string {
  // A page itself is under its heading.
  if (isPageEntry(entry)) return entry.groupLabel;
  return [entry.groupLabel, entry.pageLabel, ...(entry.within ? [entry.within] : [])].join(" › ");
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
  return holder && { ...holder, id: id as SettingsTarget, kind: "row" };
}
