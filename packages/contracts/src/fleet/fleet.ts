import { z } from "zod";
import { CallerTrust } from "../access/devices.ts";
import { LabelHue } from "../labels.ts";
import { ProviderId } from "../providers/providers.ts";
import { MachineCheckout } from "./machineProjects.ts";
import { SERVER_LAUNCHER_NAME } from "./runnerInstall.ts";
import { AnyServerRole } from "../schemas.ts";
import { TimeZone } from "../timeZone.ts";

// The machine API: what Cortex and a runner say to each other over the connection the runner opened
// (docs/features/fleet.md, ADR 0027). Everything is under `/fleet/`, except the two requests two versions that can't
// talk still have to make (`/machine/descriptor` and `/machine/update`).

/**
 * The version of the machine API a server speaks. Cortex and a runner exchange anything beyond the descriptor and the
 * update request only when theirs are compatible; app versions don't matter. Raise it when a change would make an older
 * peer misread a newer one. 2 moved the API from `/machine/` to `/fleet/`, with Sail's present names (ADR 0024). 3:
 * runners run no Sail engine, and `MachineSailConfig` carries no switches, automations or work (its revision, the engine
 * settings with the machine's limits, the totals, Pause and the approval gate), which a runner of 2 refuses. 4: the
 * start lease (ADR 0048): a runner starts a task's work only under a grant it asks for (`startGrant`), which a Cortex of 3
 * doesn't answer, and the welcome numbers the connection. 5: `MachineSailConfig`'s limits are only how many agents run at
 * once, with no daily caps or quiet hours, and a run carries no spending limit but an operation's own fixed one; a
 * runner of 4 refuses the settings and would run a review or an import on limits of its own.
 */
export const MACHINE_PROTOCOL_VERSION = 5;

/** Whether two servers may talk. Equality today; the one place to loosen it when a version stays readable. */
export const machineProtocolCompatible = (ours: number, theirs: number): boolean => ours === theirs;

/**
 * These two paths never move: a board reads the descriptor to learn the protocol, so each version has to find it where
 * every other one looks. `FLEET_UPDATE_PATH` is kept for the same reason.
 */
export const FLEET_DESCRIPTOR_PATH = "/machine/descriptor";
export const FLEET_SESSION_PATH = "/fleet/session";

/** What a runner can do, so a board never has to guess from its version. */
export const MachineCapability = z.enum([
  "status",
  "update",
  "tasks",
  "runs",
  "t3",
  "sessions",
  "sail",
  /** `POST /fleet/t3/connect`: the board connects the machine's own T3 Code, and `/fleet/status` reports it. */
  "t3Connect",
  /** `POST /fleet/sessions` takes a `launch` token, and the `link` tool finds a terminal by it. */
  "launchTokens",
  /** `POST /fleet/jobs` takes a task-less job (`MachineOperationRequest`), and `DELETE` cancels one. */
  "tasklessJobs",
  /**
   * Each project has a folder the user chose there (ADR 0019): `/fleet/projects`, the `project.clone` operation,
   * `checkouts` in its status, and a hand-over refused for a project not set up. A board's own runner keeps cloning
   * by itself and doesn't say it.
   */
  "checkouts",
  /** A board-held copy's hand-back (`DELETE /fleet/tasks/:id`), from before machines kept no copies; still sent. */
  "releaseIfIdle",
  /** `GET`/`POST /fleet/projects/:id/t3`: whether its T3 Code has each project's checkout, and adding it there. */
  "t3Projects",
  /**
   * The `fix-command` and `fix-with-agent` operations (docs/features/fleet.md#fixing-from-the-board), and
   * `sudo` in its status.
   */
  "prerequisiteFixes",
  /** Stops what works on a task (`/stop`) and gives up one it lost (`/give-up`): fleet.md#reassigning-a-task. */
  "reassign",
  /**
   * `POST /fleet/t3` answers `projectOptions`: the launch dialog's options for a task it doesn't hold yet, by its
   * project, so a board can hand a Backlog task over when a session starts on it (ADR 0020).
   */
  "launchHandOver",
  /** `GET /fleet/tasks/:id/code`, from before machines kept no copies; still sent, and read by no board. */
  "codeState",
  /**
   * A Sail run there set to T3 Code (or Auto) starts a thread in the machine's own T3 Code when it is connected
   * and has the project, else runs headless and says why; the board sends a job's runner as the automation has it.
   */
  "t3Runs",
  /**
   * `GET /fleet/attachments/:id`: an image attached there to a task it holds, or gave back within the day, which
   * the board copies back (docs/features/fleet.md#images).
   */
  "attachmentsBack",
  /**
   * Runs a cloud server's work without a task (docs/features/cortex.md#work-without-a-task): `POST /fleet/jobs` takes
   * an agent, a command or a script in a project with no held task (`MachineProjectJobRequest`), each run as Cortex
   * decided and sent it.
   */
  "projectWork",
  /**
   * Starts a CLI session itself, in a detached tmux session of its own scope (`MachineSessionRequest.start`), and
   * answers `POST /fleet/sessions/detached`: a cloud board's launch dialog options, and opening such a session again
   * (docs/features/agent-sessions.md#started-by-a-cloud-board).
   */
  "detachedSessions",
  /**
   * Keeps a store for each board of the server it works for, and takes a call under `/b/<board id>/` to that board's
   * (ADR 0038). Without it a machine works for the board it was paired with only.
   */
  "boards",
  /**
   * `POST /fleet/providers`: what its agent CLIs are, the models they list and their plan limits
   * (`MachineProviderReport`), and `cliPaths` in `PUT /fleet/settings`.
   */
  "providerReports",
  /** The `project.checklist` operation: an agent proposes a project's checks from its checkout there. */
  "checklistProposals",
  /**
   * The `skills.sync` and `skill.read` operations: the board installs its skills in the machine's agent apps and reads
   * one of the machine's own (docs/features/mcp.md#the-boards-skills), and a run carries its automation's skill.
   */
  "skills",
  /**
   * The `board.access` operation: puts the board's MCP server into one of its agent CLIs, or takes it out
   * (docs/features/mcp.md#board-access).
   */
  "boardAccess",
  /**
   * The `activity.read` operation: the commits made in its checkouts and its agents' token usage
   * (`ACTIVITY_READ_OPERATION`, docs/features/stats.md#commits).
   */
  "activityReports",
  /**
   * The `pr.base-merge-check` operation: how a PR's head moved, and on a clean base merge the checklist and the repo's
   * verify step at the merged head (`PR_BASE_MERGE_CHECK_OPERATION`, docs/guide/sail.md#review-prs).
   */
  "baseMergeChecks",
  /**
   * The `import.ticket` and `import.summarise` operations: an agent there reads a ticket through its own MCP servers,
   * or summarises a GitHub issue Cortex read (docs/features/issue-import.md#on-a-machine).
   */
  "imports",
  /** The `fs.browse` operation: its folders, for the board's folder pickers (`FS_BROWSE_OPERATION`). */
  "fsBrowse",
  /** The `project.icons` operation: the images in a project's folder, with their bytes, for the icon picker. */
  "projectIcons",
  /** `POST /fleet/folders/remotes`: the repository each of the board's folder projects' folders has by now. */
  "folderRemotes",
  /** `POST /fleet/t3` answers `catalog`: its T3 Code's models, for the board's model pickers (`T3ModelCatalog`). */
  "t3Catalog",
  /**
   * Work it is sent for a task starts from the task's target branch, says so to the agent and is reviewed against it
   * (`taskTarget`, docs/features/github-prs.md#target-branches). One without it takes such a task for one of the
   * default branch, so it is sent none (`machineWait`).
   */
  "targetBranch",
  /** `GET /fleet/log`: its latest log lines, for `logs --machine` (docs/features/fleet.md#logs). */
  "logs",
  /** It passes on what an agent shows to get the key, the code or the file of its own command (`COMMAND_CLAIM_HEADER`). */
  "commandClaims",
  /**
   * Starts one planning session for several of a project's tasks, in the project's own folder: a thread in its T3 Code or
   * a CLI session (op `plan` of `POST /fleet/t3` and `POST /fleet/sessions/detached`, ADR 0064).
   */
  "planningSessions",
]);
export type MachineCapability = z.infer<typeof MachineCapability>;

/**
 * `GET /machine/descriptor`, served without a token: who this server is. Cortex asks it first over a new connection,
 * to learn the machine's protocol and identity.
 */
export const MachineDescriptor = z.object({
  /** The product id, so a board can tell our server from whatever else answers on the address. */
  id: z.string(),
  /** The data dir's instance id: the machine's identity, which never changes. */
  instanceId: z.uuid(),
  /** What the user calls the machine: its hostname unless set. */
  name: z.string(),
  version: z.string(),
  protocolVersion: z.number().int().positive(),
  role: AnyServerRole,
  /** Capabilities this board doesn't know yet are dropped, not an error: a newer runner stays readable. */
  capabilities: z.array(z.string()).transform((list) => list.filter((c) => MachineCapability.safeParse(c).success)),
  /** Whether the runner has a Cortex to connect to, connected now or not. */
  paired: z.boolean(),
  /**
   * A runner that is part of a board's own install on that machine (a desktop app that lets other machines run tasks
   * there): it updates with that app, so a board never asks it to. Missing from runners before it, which are false.
   */
  updatesWithApp: z.boolean().default(false),
});
export type MachineDescriptor = z.infer<typeof MachineDescriptor>;

/** The Cortex a runner is connected to. */
export const PairedBoard = z.object({
  instanceId: z.uuid(),
  name: z.string().trim().min(1).max(100),
});
export type PairedBoard = z.infer<typeof PairedBoard>;

/** `GET /fleet/session`: what the token that asked is good for. */
export const MachineSession = z.object({
  tokenId: z.string(),
  board: PairedBoard,
  pairedAt: z.string(),
  machine: MachineDescriptor,
});
export type MachineSession = z.infer<typeof MachineSession>;

// --- What a paired board asks a runner (docs/features/fleet.md#status-and-logins) ---

export const FLEET_STATUS_PATH = "/fleet/status";
/** The most lines of its log a server keeps to show, Cortex or runner, and so the most `logs` gives. */
export const LOG_LINES_KEPT = 2000;
/** `GET`: the latest lines of the machine's log, as it masked them (MachineLog). */
export const FLEET_LOG_PATH = "/fleet/log";
export const MachineLogQuery = z.object({
  lines: z.coerce.number().int().min(1).max(LOG_LINES_KEPT),
  /** Only lines with this text, in any case. */
  search: z.string().max(200).optional(),
});
export const MachineLog = z.object({ lines: z.array(z.string()) });
export type MachineLog = z.infer<typeof MachineLog>;
/**
 * `DELETE /fleet/stores/:boardId`: the server deleted that board, so the machine removes its store of it (ADR 0038).
 * The machine's, not a board's: sent without a board in front. 409 while the store still holds a task of the board.
 */
export const FLEET_STORES_PATH = "/fleet/stores";
/** Never moves: a board sends it to a runner of another protocol version, to end the mismatch. */
export const FLEET_UPDATE_PATH = "/machine/update";

/** The logins a runner needs to run agents and push their work. */
export const MachineLoginName = z.enum(["claude", "codex", "gh", "git"]);
export type MachineLoginName = z.infer<typeof MachineLoginName>;

/**
 * `ok`: installed and logged in. `logged-out`: installed, with no login the check could find. `missing`: not on the
 * runner's PATH. `unknown`: the check itself failed.
 */
export const MachineLoginState = z.enum(["ok", "logged-out", "missing", "unknown"]);
export type MachineLoginState = z.infer<typeof MachineLoginState>;

export const MachineLogin = z.object({
  name: MachineLoginName,
  state: MachineLoginState,
  /** What to do about it, or what was found; null when there is nothing to add. */
  detail: z.string().nullable(),
});
export type MachineLogin = z.infer<typeof MachineLogin>;

/**
 * Where a runner is with an update its board asked for. `waiting`: it has runs in flight and updates once they end.
 * `restarting`: the new release is in place and the service is starting it. `failed` keeps the old version running.
 */
export const MachineUpdateState = z.object({
  state: z.enum(["idle", "waiting", "downloading", "restarting", "failed"]),
  targetVersion: z.string().nullable(),
  error: z.string().nullable(),
});
export type MachineUpdateState = z.infer<typeof MachineUpdateState>;

/**
 * The machine's own T3 Code, as its runner sees it. `connected`: a token that works and allows starting threads (or
 * isn't known not to). `read-only`: a token that works but can't start threads. `not-connected`: no token.
 * `not-running`: T3 Code isn't found on the machine, or doesn't answer, with what was seen in `detail`. `error`: T3 Code refuses the token, with its sentence in `detail`.
 */
export const MachineT3State = z.enum(["connected", "read-only", "not-connected", "not-running", "error"]);
export type MachineT3State = z.infer<typeof MachineT3State>;

export const MachineT3Status = z.object({
  state: MachineT3State,
  /** What T3 Code said, or what to do; null when there is nothing to add. */
  detail: z.string().nullable(),
});
export type MachineT3Status = z.infer<typeof MachineT3Status>;

/**
 * What is said of a T3 Code that was reached and didn't answer in time. In a machine's status it is the `detail` of
 * `not-running`, not a state of its own: a Cortex from before it reads the status all the same.
 */
export const T3_NOT_ANSWERING = "T3 Code is running but isn't answering";

/** The same of one that answered, but not with what the board asked for (an error, a newer version's reply). */
export const T3_ODD_ANSWER = "T3 Code is running but gave an unexpected answer";
export const t3OddAnswer = (what?: string): string => (what ? `${T3_ODD_ANSWER} (${what})` : T3_ODD_ANSWER);

/** What is wrong with a machine's T3 Code that runs and still can't be used; null for any other, one not running too. */
export function t3Trouble(t3: MachineT3Status | null | undefined): { label: string; says: string } | null {
  if (t3?.state !== "not-running") return null;
  if (t3.detail === T3_NOT_ANSWERING) return { label: "Not answering", says: "isn't answering" };
  if (t3.detail?.startsWith(T3_ODD_ANSWER)) return { label: "Unexpected answer", says: "gave an unexpected answer" };
  return null;
}

/** That a machine's T3 Code isn't running, or what is wrong with it when it is, as a sentence with no full stop. */
export function t3StoppedOn(machineName: string, t3: MachineT3Status): string {
  const trouble = t3Trouble(t3);
  return trouble
    ? `T3 Code on ${machineName} is running but ${trouble.says}`
    : `T3 Code isn't running on ${machineName}`;
}

/**
 * Why a machine's T3 Code can't start a thread now, as a sentence; null when it can (connected), or when that isn't
 * known (not reached since the board started, or a runner from before it reported its T3 Code): the launch then says.
 */
export function machineT3Unavailable(machineName: string, t3: MachineT3Status | null | undefined): string | null {
  const settings = `Settings › Cortex › ${machineName}`;
  switch (t3?.state) {
    case "connected":
      return null;
    case "read-only":
      return `${machineName}'s T3 Code is connected read-only, so it can't start threads: connect it again under ${settings}`;
    case "not-connected":
      return `${machineName}'s T3 Code isn't connected: connect it under ${settings}`;
    case "not-running":
      return t3StoppedOn(machineName, t3);
    case "error":
      return `${machineName}'s T3 Code refused its connection: connect it again under ${settings}`;
    case undefined:
      return null;
  }
}

/**
 * Why this machine's T3 Code can't take a run, in the words of "Ran headless on engine: …" and
 * "T3 Code threads can't start there: …"; null when it can.
 */
export function t3StateBlocker(status: MachineT3Status): string | null {
  switch (status.state) {
    case "connected":
      return null;
    case "read-only":
      return "its T3 Code connection can only read, so it can't start threads";
    case "not-connected":
      return "its T3 Code isn't connected";
    case "not-running": {
      const trouble = t3Trouble(status);
      if (trouble) return `T3 Code is running there but ${trouble.says}`;
      return status.detail ? `T3 Code isn't answering there (${status.detail})` : "T3 Code isn't running there";
    }
    case "error":
      return `its T3 Code refused the connection${status.detail ? ` (${status.detail})` : ""}`;
  }
}

/**
 * Takes new work, a machine's setting. `yes`: anything. `picked`: only what the user picks it for, by naming it or
 * putting it on an "Only these" list, so Any machine leaves it out (ADR 0054). `no`: nothing new; it finishes what it
 * holds.
 */
export const TakesWork = z.enum(["yes", "picked", "no"]);
export type TakesWork = z.infer<typeof TakesWork>;

/** Why the board doesn't pick a machine set to `picked`, with no full stop. */
export const onlyPickedTasks = (name: string): string => `${name} only takes tasks you pick it for`;

/**
 * Whether a machine's T3 Code can take work from the board now: the machine is connected and takes new work, and
 * its T3 Code is connected with a token that can start threads. Cortex has no T3 Code of its own, so T3 Code is ready
 * for the board when one machine's is: its model pickers read the models from that machine.
 */
export const machineT3Ready = (machine: Pick<Machine, "connection" | "takesWork" | "t3">): boolean =>
  machine.connection === "connected" && machine.takesWork !== "no" && machine.t3?.state === "connected";

/**
 * Whether git can push from the runner's checkout of a project, to the URL that checkout pushes to. `ok`: a dry-run
 * push got through. `failing`: it was refused, with why and the fix in `detail`. `not-cloned`: the runner has no
 * checkout of it (yet). `unknown`: being checked, or the check didn't finish.
 */
export const MachinePushState = z.enum(["ok", "failing", "not-cloned", "unknown"]);
export type MachinePushState = z.infer<typeof MachinePushState>;

/** The `detail` of an `unknown` push whose first check is still running, so the card can say so rather than "Couldn't check". */
export const MACHINE_PUSH_CHECKING = "Being checked.";

export const MachinePush = z.object({
  /** The board's id for the project. */
  projectId: z.string(),
  title: z.string(),
  /** How the checkout's `origin` pushes; null when not known (not cloned, or no push URL). */
  transport: z.enum(["https", "ssh", "other"]).nullable(),
  /** The host it pushes to, `github.com` say; null when not known. */
  host: z.string().nullable(),
  state: MachinePushState,
  /** Why it fails and how to fix it, or what is going on; null when there is nothing to add. */
  detail: z.string().nullable(),
  /** A command that fixes it on the machine (`gh auth setup-git`), for the user or an agent to run; null when none. */
  command: z.string().nullable(),
});
export type MachinePush = z.infer<typeof MachinePush>;

// --- What a machine is ready for (docs/features/fleet.md#ready-for) ---

/** The package managers a fix command can be written for. */
export const PackageManager = z.enum(["pacman", "apt", "dnf", "zypper", "apk", "brew"]);
export type PackageManager = z.infer<typeof PackageManager>;

/**
 * The machine's operating system, as far as the runner could tell: `id` is os-release's `ID` (`arch`, `ubuntu`) or
 * `macos`, `name` what to call it, `packageManager` the first one found on a login shell's PATH. Each null when unknown.
 */
export const MachineOs = z.object({
  id: z.string().max(64).nullable(),
  name: z.string().max(200).nullable(),
  packageManager: PackageManager.nullable().catch(null),
});
export type MachineOs = z.infer<typeof MachineOs>;

/**
 * What sort of computer the machine is, for its icon and the filters: by its chassis, its battery, or on Windows also
 * its edition of the system (`fleet/runner/machineKind.ts`).
 */
export const MachineKind = z.enum(["laptop", "desktop", "server"]);
export type MachineKind = z.infer<typeof MachineKind>;

/**
 * What a check is for: headless runs (logins, pushes), T3 Code threads, or CLI sessions in a terminal (ssh, tmux, each
 * CLI on a login shell's PATH).
 */
export const MachineReadinessGroup = z.enum(["headless", "t3", "cli"]);
export type MachineReadinessGroup = z.infer<typeof MachineReadinessGroup>;

/** `ok`; `missing`: not installed; `failing`: there but refused or not set up; `unknown`: couldn't tell. */
export const MachineCheckState = z.enum(["ok", "missing", "failing", "unknown"]);
export type MachineCheckState = z.infer<typeof MachineCheckState>;

/** A command that fixes a check, and where to run it: on the machine, or on the board's own machine (`ssh-copy-id`). */
export const MachineFix = z.object({
  command: z.string().min(1).max(500),
  where: z.enum(["machine", "here"]),
});
export type MachineFix = z.infer<typeof MachineFix>;

/**
 * One thing the runner checked for a group, beyond its logins: `tmux`, or `cli:<harness>` for a CLI on a login
 * shell's PATH (what an ssh session there finds), or `t3:antigravity-links` for T3 Code's Antigravity skill links.
 */
export const MachineReadinessItem = z.object({
  id: z.string().min(1).max(64),
  group: MachineReadinessGroup,
  state: MachineCheckState,
  /** Why, or what to do; null when there is nothing to add. */
  detail: z.string().max(1000).nullable(),
  fix: MachineFix.nullable(),
});
export type MachineReadinessItem = z.infer<typeof MachineReadinessItem>;

/**
 * Whether the user the runner runs as can become root without a password: `passwordless` (sudo for some or all
 * commands, doas `nopass`, or the docker, lxd or incus group, so an agent there could run anything as root), `asks`
 * (sudo or doas wants a password), `none` (neither is there).
 */
export const MachineSudo = z.enum(["passwordless", "asks", "none"]);
export type MachineSudo = z.infer<typeof MachineSudo>;

/** `GET /fleet/status`: what the board shows about a connected machine. */
export const MachineStatus = z.object({
  version: z.string(),
  /** The release platform the runner runs on, `linux-x64` say. */
  platform: z.string(),
  /** Agent runs going on now; an update waits for none. */
  runsInFlight: z.number().int().nonnegative(),
  /**
   * Those of `runsInFlight` that are an agent, so not a clone, a check, a command or a script. Absent from a runner from
   * before it was told apart, whose `runsInFlight` stands in.
   */
  agentsInFlight: z.number().int().nonnegative().optional(),
  // A login this board doesn't know yet is dropped, as with capabilities.
  logins: z
    .array(z.unknown())
    .transform((list) => list.flatMap((l) => (MachineLogin.safeParse(l).success ? [MachineLogin.parse(l)] : []))),
  update: MachineUpdateState,
  /** Whether the runner can update itself: installed by the install script and running as its service. */
  selfUpdate: z.boolean(),
  /**
   * Its own T3 Code; null from a runner before `t3Connect`. A state this board doesn't know drops only this part, as
   * with logins, so a newer runner's status stays readable.
   */
  t3: z
    .unknown()
    .optional()
    .transform((value) => MachineT3Status.safeParse(value).data ?? null),
  /**
   * Whether each of its projects can push; null from a runner before per-project checks. An entry this board can't
   * read is dropped, as with logins.
   */
  pushes: z
    .unknown()
    .optional()
    .transform((value) => (Array.isArray(value) ? value.flatMap((p) => MachinePush.safeParse(p).data ?? []) : null)),
  /** Its operating system; null from a runner before readiness checks, or one that couldn't tell. */
  os: z
    .unknown()
    .optional()
    .transform((value) => MachineOs.safeParse(value).data ?? null),
  /** Laptop, desktop or server; null from a runner before it was reported, or one that couldn't tell. */
  kind: z
    .unknown()
    .optional()
    .transform((value) => MachineKind.safeParse(value).data ?? null),
  /**
   * What it checked beyond logins (tmux, each CLI on a login shell's PATH); null from a runner before readiness
   * checks. An item this board can't read (a group or state it doesn't know) is dropped.
   */
  readiness: z
    .unknown()
    .optional()
    .transform((value) =>
      Array.isArray(value) ? value.flatMap((item) => MachineReadinessItem.safeParse(item).data ?? []) : null,
    ),
  /** What sudo does there; null from a runner without `prerequisiteFixes`, on Windows, or when it couldn't tell. */
  sudo: z
    .unknown()
    .optional()
    .transform((value) => MachineSudo.safeParse(value).data ?? null),
  /** Each project's checkout there (ADR 0019); null from a runner without `checkouts`. Unreadable entries are dropped. */
  checkouts: z
    .unknown()
    .optional()
    .transform((value) =>
      Array.isArray(value) ? value.flatMap((p) => MachineCheckout.safeParse(p).data ?? []) : null,
    ),
  /** The zone its clock goes by; null from a runner without `projectWork`, or one this board doesn't know. */
  timeZone: z
    .unknown()
    .optional()
    .transform((value) => TimeZone.safeParse(value).data ?? null),
  /**
   * The machine's own Share session history switch, which only its owner sets, on the machine
   * (`<launcher> share-sessions`); not the copy of the board's switch it keeps. Null from a runner that doesn't say.
   */
  sharesSessions: z
    .unknown()
    .optional()
    .transform((value) => (typeof value === "boolean" ? value : null)),
});
export type MachineStatus = z.infer<typeof MachineStatus>;
/** What a runner sends, before the board's tolerant parse. */
export type MachineStatusInput = z.input<typeof MachineStatus>;

export const FLEET_T3_CONNECT_PATH = "/fleet/t3/connect";

/**
 * `POST /fleet/t3/connect`, and the board's `POST /api/fleet/:id/t3/connect`: a T3 pairing link (or code) made
 * in the machine's own T3 Code, or a bearer token. It passes through the board, which never keeps it.
 */
export const ConnectMachineT3Input = z.object({ value: z.string().trim().min(1).max(4_000) });
export type ConnectMachineT3Input = z.infer<typeof ConnectMachineT3Input>;

/** What the runner answers: its T3 Code as it is now, and a warning (a read-only link) when there is one. */
export const ConnectMachineT3Result = z.object({
  t3: MachineT3Status,
  warning: z.string().nullable(),
});
export type ConnectMachineT3Result = z.infer<typeof ConnectMachineT3Result>;

/** A release version: what a runner may be asked to update to, and nothing that could name a path. */
export const ReleaseVersion = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/, "A version like 1.4.2");

/**
 * `POST /machine/update`: the board asking the runner to move to `version`. The one request a board sends whatever
 * the protocol versions, since updating is how a mismatch ends: **its shape and its answer (`MachineUpdateState`)
 * must stay readable by every version**. `now` updates with runs in flight, which the restart ends.
 */
export const UpdateMachineRequest = z.object({
  version: ReleaseVersion,
  now: z.boolean().default(false),
});
export type UpdateMachineRequest = z.infer<typeof UpdateMachineRequest>;

/** -1, 0 or 1 as release version `a` is older than, the same as or newer than `b`. A pre-release is older than its release. */
export function compareReleaseVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.split("-", 2);
    return { parts: core.split(".").map((n) => Number(n) || 0), pre: pre ?? null };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return comparePrerelease(left.pre, right.pre);
}

/** Semver's order of two pre-release tags: field by field, numbers as numbers (`rc.2` before `rc.10`). */
function comparePrerelease(a: string, b: string): number {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i];
    const y = right[i];
    // A tag that runs out first is the earlier one.
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Math.sign(Number(x) - Number(y));
    // A number sorts before a word.
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// --- The machines a board is connected to (docs/features/fleet.md#connecting-a-machine) ---

/**
 * A machine's short prefix: one to three capitals or digits, starting with a letter. A task made on the machine
 * while the board can't be reached is numbered with it (`#E7`), so it is unique and fixed once a task carries it.
 */
export const MachinePrefix = z
  .string()
  .trim()
  .transform((p) => p.toUpperCase())
  .pipe(z.string().regex(/^[A-Z][A-Z0-9]{0,2}$/, "One to three letters or digits, starting with a letter"));

/** The prefix to offer for a machine called `name` that isn't in `taken`: its initial, then initial and a letter or digit. */
export function suggestMachinePrefix(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((p) => p.toUpperCase()));
  const letters = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const initial = /[A-Z]/.exec(letters)?.[0] ?? "M";
  const rest = letters.slice(letters.indexOf(initial) + 1);
  const second = [...rest.split(""), ..."23456789".split("")];
  const candidates = [initial, ...second.map((c) => initial + c)];
  for (const candidate of candidates) if (!used.has(candidate)) return candidate;
  for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") if (!used.has(a + b)) return a + b;
  }
  return initial;
}

/**
 * The connection the machine opens itself (fleetConnection.ts), with the credential `deviceId` names. It is made by the
 * machine connecting, never by the user: a board can only wait for it.
 */
export const SocketMachineRoute = z.object({
  kind: z.literal("socket"),
  deviceId: z.string().min(1).max(64),
});
export type SocketMachineRoute = z.infer<typeof SocketMachineRoute>;

/** One way to reach a machine. A machine's routes are tried in order; the first is the one preferred. */
export const MachineRoute = z.discriminatedUnion("kind", [SocketMachineRoute]);
export type MachineRoute = z.infer<typeof MachineRoute>;

/** How a route reads in a sentence. */
export function machineRouteLabel(_route: MachineRoute): string {
  return "its own connection";
}

/**
 * `active`: the route in use. `standby`: not tried, as a better one works. `connecting`: being tried. `failed`: its
 * last try failed, and `retryAt` is when the next one is due.
 */
export const MachineRouteState = z.object({
  status: z.enum(["active", "standby", "connecting", "failed"]),
  error: z.string().nullable(),
  retryAt: z.string().nullable(),
});
export type MachineRouteState = z.infer<typeof MachineRouteState>;

/**
 * `connected`: reachable, paired and on our protocol. `connecting`: no route tried yet. `unreachable`: no route
 * works now; they are retried. `needs-update`: reachable on another protocol version, so nothing is exchanged with
 * it but the update request. `revoked`: reachable, but it no longer accepts this board's token.
 */
export const MachineConnection = z.enum(["connected", "connecting", "unreachable", "needs-update", "revoked"]);
export type MachineConnection = z.infer<typeof MachineConnection>;

/** A machine this board is connected to, with what was last seen of it and how it is reached now. */
export const Machine = z.object({
  id: z.string(),
  /** The runner's instance id: who must answer on every route. */
  instanceId: z.uuid(),
  name: z.string(),
  prefix: z.string(),
  /** A task carries the prefix, so it can't change any more. */
  prefixFixed: z.boolean(),
  routes: z.array(MachineRoute),
  connection: MachineConnection,
  /** Why it isn't connected, in a sentence; null when it is. */
  error: z.string().nullable(),
  /** The index in `routes` of the one in use; null when none is. */
  activeRoute: z.number().int().nullable(),
  routeStates: z.array(MachineRouteState),
  /** As last seen; null until it has answered once. */
  version: z.string().nullable(),
  protocolVersion: z.number().int().nullable(),
  platform: z.string().nullable(),
  logins: z.array(MachineLogin).nullable(),
  /** Its runs going, as it last said: what its update waits for. A run ends once its thread or terminal has started. */
  runsInFlight: z.number().int().nullable(),
  /**
   * The agents at work there however they run, for every board (`countAgents`): what its page and the map say. Null
   * while `runsInFlight` is.
   */
  agentsAtWork: z.number().int().nullable(),
  selfUpdate: z.boolean().nullable(),
  /** Its own T3 Code, as it last reported it; null when not known (not reached yet, or a runner before `t3Connect`). */
  t3: MachineT3Status.nullable(),
  /**
   * Whether each project it has can push, as it last reported; null when not known (not reached yet, or a runner
   * before per-project checks). Kept in memory only.
   */
  pushes: z.array(MachinePush).nullable(),
  /** Its operating system, as it last reported it; null when not known. Kept in memory only. */
  os: MachineOs.nullable(),
  /** Laptop, desktop or server, as it last reported it; null for one that never said. */
  kind: MachineKind.nullable().default(null),
  /** What it last reported checking beyond logins; null when not known (not reached yet, or an older runner). */
  readiness: z.array(MachineReadinessItem).nullable(),
  /**
   * Whether the board can have it fix what it is missing (`prerequisiteFixes`), and what sudo does there, which
   * decides Fix with agent; null for a runner that can't, or one not heard from yet.
   */
  fixes: z.object({ sudo: MachineSudo.nullable() }).nullable(),
  /** Part of the board install on that machine, which updates it (MachineDescriptor.updatesWithApp); never asked to. */
  updatesWithApp: z.boolean(),
  /**
   * A runner that clones the projects it is given rather than using folders the user chose: an older version's board
   * runner (ADR 0017). Cortex's own runner updates with its app too, but has folders the user chose.
   */
  clonesProjects: z.boolean(),
  /** The update this board asked for, as the runner last reported it; null when none was asked. */
  update: MachineUpdateState.nullable(),
  /** `older`: the board will update it. `newer`: the board is the one behind. Null when not known. */
  versionState: z.enum(["same", "older", "newer"]).nullable(),
  /** What the user says of the machine, for whoever picks one ("strong GPU"); null without. */
  note: z.string().nullable(),
  /**
   * Its colour on cards and labels, as a hue, for every board. Its own from when it joined, until the owner picks
   * another. Null from an older server, or for one that isn't on the server's list.
   */
  color: LabelHue.nullable().default(null),
  /**
   * Whether it takes the board's Sail settings (the `sail` capability): every current runner does, though none starts
   * anything by itself; false means it needs an update. Null until it has answered.
   */
  runsSail: z.boolean().nullable(),
  /** Whether it starts a task from its target branch (the `targetBranch` capability). Null until it has answered. */
  knowsTargetBranches: z.boolean().nullable().optional(),
  /** Whether it starts one planning session for several tasks (`planningSessions`). Null until it has answered. */
  plansSeveralTasks: z.boolean().nullable().optional(),
  /** The board's projects it has a folder for (ADR 0019), as it last said; null when it hasn't said, or needs none. */
  projectsSetUp: z.array(z.string()).nullable(),
  /** The zone its clock goes by, as it last said: its schedules are in it. Null when it hasn't said. */
  timeZone: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  /**
   * The machine it may be a new install of, going by its name ("engine 2" of "engine"), with why it can't take that
   * one's place now (null when it can). Null when no other has the name.
   */
  replaces: z.object({ id: z.string(), name: z.string(), refusal: z.string().nullable() }).nullable(),
  /** Takes new work: the machine's, for every board (ADR 0038). */
  takesWork: TakesWork,
  /**
   * Whether other machines' agents and the board may read the transcripts of the agent sessions that ran on it (Share
   * session history). The machine's, for every board; on unless the owner switched it off.
   */
  shareSessions: z.boolean(),
  /**
   * The machine's own Share session history switch, as it last reported it: only its owner sets it, on the machine, and
   * nothing the board sends changes it. A transcript is read only while both are on. Null until it has said.
   */
  machineSharesSessions: z.boolean().nullable(),
  /** How far the owner trusts its agents, from its credential (ADR 0046); `self` for this computer's own runner. */
  trust: CallerTrust.default("ask"),
  /** Whether agents on it may pass on the owner's yes to a task (approve_task, ADR 0056). */
  passesOnYes: z.boolean().default(false),
  /** This computer's runner, inside the Cortex on it (ADR 0041). */
  thisComputer: z.boolean().default(false),
  /**
   * It starts nothing new while its server waits to restart: for an update of the Cortex it is in (ADR 0057), or because
   * the app there hands it over to the background service or back (ADR 0058).
   */
  heldForUpdate: z.boolean().default(false),
});
export type Machine = z.infer<typeof Machine>;

export const MachineDisplayName = z.string().trim().min(1).max(100);

export const MACHINE_NOTE_MAX = 120;

/** Why a session's transcript isn't read: the board's Share session history is off for its machine. Cortex and the machine both say it. */
export const notSharingSessions = (machine: string): string =>
  `${machine} doesn't share its session history: Share session history is off for it in Settings → Cortex.`;

/** What the machine's owner runs there to switch its own Share session history on or off. */
export const shareSessionsCommand = (on: boolean): string =>
  `${SERVER_LAUNCHER_NAME} share-sessions ${on ? "on" : "off"}`;

/** Why a session's transcript isn't read: the machine's owner switched its own Share session history off, on the machine. */
export const keptOnMachine = (machine: string): string =>
  `${machine} doesn't share its session history: its owner switched Share session history off on the machine itself.`;

/**
 * The `details` of a machine's refusal to serve a transcript, so Cortex says it with its own name for the machine:
 * `not-shared` when the board's switch is off in the machine's copy of it, `kept-on-machine` when the machine's own is.
 */
export const SessionsNotShared = z.object({ sessions: z.enum(["not-shared", "kept-on-machine"]) });
export type SessionsNotShared = z.infer<typeof SessionsNotShared>;

/** `PATCH /api/fleet/:id`. `routes` replaces the list, in the order to try them. */
export const UpdateMachineInput = z.object({
  name: MachineDisplayName.optional(),
  prefix: MachinePrefix.optional(),
  /** Blank or null takes the note off. */
  note: z
    .string()
    .trim()
    .max(MACHINE_NOTE_MAX)
    .nullable()
    .transform((note) => note || null)
    .optional(),
  color: LabelHue.optional(),
  /** Share session history: whether its sessions' transcripts may be read from elsewhere. */
  shareSessions: z.boolean().optional(),
  /** Takes new work, from every board. */
  takesWork: TakesWork.optional(),
});
export type UpdateMachineInput = z.infer<typeof UpdateMachineInput>;

/**
 * `POST /api/fleet/:id/replace`: the machine's old install is gone, and the one given takes its place: its name, prefix,
 * settings and tasks (ADR 0031). With the install as well as the machine, so a second click is known for one.
 */
export const ReplaceMachineInput = z.object({ machineId: z.string().min(1), instanceId: z.uuid() });
export type ReplaceMachineInput = z.infer<typeof ReplaceMachineInput>;

/** `POST /api/fleet/:id/update`. `now` doesn't wait for the machine's runs to end. */
export const RequestMachineUpdateInput = z.object({ now: z.boolean().default(false) });
export type RequestMachineUpdateInput = z.infer<typeof RequestMachineUpdateInput>;

/** `POST /api/fleet/:id/t3/connect` answers the machine, its status read again, and the runner's warning. */
export const ConnectMachineT3Response = z.object({ machine: Machine, warning: z.string().nullable() });
export type ConnectMachineT3Response = z.infer<typeof ConnectMachineT3Response>;

/** Where a machine connects to this board, for the command its owner runs there. */
export const JoinAddress = z.object({
  /** A cloud server's public address, or a local Cortex's on the tailnet; null when the server knows none. */
  url: z.string().nullable(),
  /** Whether another computer gets an answer there: not from a server that listens on its own computer only. */
  listens: z.boolean(),
  /**
   * A cloud server's own address, which Add machine shows as it is. A local Cortex's (false) is only a suggestion: the
   * owner may enter another, such as an https proxy in front of it.
   */
  fixed: z.boolean().default(false),
});
export type JoinAddress = z.infer<typeof JoinAddress>;

/** `GET /api/fleet`. */
export const FleetResponse = z.object({
  machines: z.array(Machine),
  /** The server's version, which the line that installs a machine names: an open page may be from an earlier one. */
  version: z.string(),
  /** The line without a join. Only for a page still open from before `version`, which shows it as it is. */
  installCommand: z.string(),
  /** Where the line that installs a machine takes the release files from, when it isn't GitHub. */
  releaseUrl: z.string().nullable().default(null),
  /** Whether this board's version has a release a machine can install: false for one run from source. */
  releaseAvailable: z.boolean(),
  /**
   * The providers something would run on a machine (configuredProviders): the card checks only these. Absent from an
   * older server, which reads as every provider added and on.
   */
  providersInUse: z.array(ProviderId).optional(),
  joinAddress: JoinAddress,
  /** Where Cortex itself runs: behind a cloud host's proxy, or on a computer of the user's. */
  cortexOn: z.enum(["cloud", "computer"]).default("computer"),
});
export type FleetResponse = z.infer<typeof FleetResponse>;

/**
 * The `details` of a session error on a machine that a T3 Code thread there would avoid (no ssh route, no tmux, the CLI
 * missing): the web offers to start one, or to connect the machine's T3 Code first.
 */
export const MachineT3Offer = z.object({ t3: z.literal("offer"), machineId: z.string().min(1) });
export type MachineT3Offer = z.infer<typeof MachineT3Offer>;
