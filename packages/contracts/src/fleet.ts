import { z } from "zod";
import { DEFAULT_RUNNER_PORT } from "./desktop.ts";
import { ProviderId } from "./providers.ts";
import { MachineCheckout } from "./machineProjects.ts";
import { MachineLocalBoards } from "./machineBoards.ts";
import { ServerRole } from "./schemas.ts";
import { SailLimitsOverride } from "./sailLimits.ts";
import { TimeZone } from "./timeZone.ts";

// The machine API: what a board (bridge) and a runner on another machine say to each other
// (docs/features/fleet.md, ADR 0015). Everything is under `/fleet/`, except the three requests two versions that can't
// talk still have to make (`/machine/descriptor`, `/machine/pair` and `/machine/update`).

/**
 * The version of the machine API a server speaks. A board and a runner exchange anything beyond the descriptor and
 * pairing only when theirs are compatible; app versions don't matter. Raise it when a change would make an older
 * peer misread a newer one. 2 moved the API from `/machine/` to `/fleet/`, with Sail's present names (ADR 0024).
 */
export const MACHINE_PROTOCOL_VERSION = 2;

/** Whether two servers may talk. Equality today; the one place to loosen it when a version stays readable. */
export const machineProtocolCompatible = (ours: number, theirs: number): boolean => ours === theirs;

/**
 * These two paths never move: a board reads the descriptor to learn the protocol, so each version has to find it where
 * every other one looks. `FLEET_UPDATE_PATH` is kept for the same reason.
 */
export const FLEET_DESCRIPTOR_PATH = "/machine/descriptor";
export const FLEET_PAIR_PATH = "/machine/pair";
export const FLEET_SESSION_PATH = "/fleet/session";

/** What a runner can do, so a board never has to guess from its version. */
export const MachineCapability = z.enum([
  "pairing",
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
  /**
   * The `taskSessions.request` held edit: a session Orchestrate asked for on a task the machine holds, which the
   * machine's own Task sessions starts.
   */
  "taskSessions",
  /** `POST /fleet/jobs` takes a task-less job (`MachineOperationRequest`), and `DELETE` cancels one. */
  "tasklessJobs",
  /**
   * Each project has a folder the user chose there (ADR 0019): `/fleet/projects`, the `project.clone` operation,
   * `checkouts` in its status, and a hand-over refused for a project not set up. A board's own runner keeps cloning
   * by itself and doesn't say it.
   */
  "checkouts",
  /**
   * `DELETE /fleet/tasks/:id` takes `ReleaseQuery`: it refuses while the task is busy there (`ifIdle`), cleans up
   * its worktrees and says why it came back (`handBack`), so the board hands finished tasks back by itself.
   */
  "releaseIfIdle",
  /** `GET`/`POST /fleet/projects/:id/t3`: whether its T3 Code has each project's checkout, and adding it there. */
  "t3Projects",
  /**
   * The `fix-command` and `fix-with-agent` operations (docs/features/fleet.md#fixing-from-the-board), and
   * `sudo` in its status.
   */
  "prerequisiteFixes",
  /**
   * Takes a task over from another machine, on a fresh branch (`HandOverRequest.fork`), stops what works on a task
   * (`/stop`) and gives up one it lost (`/give-up`): fleet.md#reassigning-a-task.
   */
  "reassign",
  /**
   * `POST /fleet/t3` answers `projectOptions`: the launch dialog's options for a task it doesn't hold yet, by its
   * project, so a board can hand a Backlog task over when a session starts on it (ADR 0020).
   */
  "launchHandOver",
  /**
   * `GET /fleet/tasks/:id/code`: what a task it holds has that origin doesn't (unpushed commits, uncommitted
   * changes), which the board checks before it moves the task to another machine (#234).
   */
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
   * Runs a cloud server's work without a task (docs/features/cortex.md#work-without-a-task): it goes by the `work` its
   * board gives it in `PUT /fleet/sail`, and `POST /fleet/jobs` takes an agent, a command or a script in a project with
   * no held task (`MachineProjectJobRequest`).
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
   * `/fleet/boards*`: lists the boards on that machine's own computer and lets the server's owner make, rename,
   * archive, restore and delete them there (ADR 0038).
   */
  "manageBoards",
  /**
   * Asks its board for the go-ahead (the bridge's `goAhead`) before it first starts a task it was picked for on Any
   * machine, and sends its load and free slots with its heartbeat (ADR 0039). Without it a machine is never picked.
   */
  "goAhead",
  /**
   * Keeps no copies of a Cortex's tasks (ADR 0042): its agents' calls go to Cortex over its connection, and the work Cortex
   * sends comes with its task. Said by every runner of this version; what counts is that it connects to a Cortex.
   */
  "passThrough",
]);
export type MachineCapability = z.infer<typeof MachineCapability>;

/**
 * `GET /machine/descriptor`, served without a token: who this server is. A board reads it before it sends a pairing
 * code or a token anywhere, and sends neither unless `instanceId` is the one it expects.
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
  role: ServerRole,
  /** Capabilities this board doesn't know yet are dropped, not an error: a newer runner stays readable. */
  capabilities: z.array(z.string()).transform((list) => list.filter((c) => MachineCapability.safeParse(c).success)),
  /** Whether a board is paired with it. A runner serves one board, so a paired one refuses any other. */
  paired: z.boolean(),
  /**
   * A runner that is part of a board's own install on that machine (a desktop app that lets other machines run tasks
   * there): it updates with that app, so a board never asks it to. Missing from runners before it, which are false.
   */
  updatesWithApp: z.boolean().default(false),
});
export type MachineDescriptor = z.infer<typeof MachineDescriptor>;

/** The board a runner is paired with. */
export const PairedBoard = z.object({
  instanceId: z.uuid(),
  name: z.string().trim().min(1).max(100),
});
export type PairedBoard = z.infer<typeof PairedBoard>;

/** `POST /machine/pair`: a one-time pairing code, and who is asking. */
export const PairMachineInput = z.object({
  code: z.string().trim().min(1).max(64),
  board: PairedBoard,
});
export type PairMachineInput = z.infer<typeof PairMachineInput>;

/** The token is returned this once and stored only hashed on the runner. */
export const PairMachineResult = z.object({
  token: z.string().min(1),
  tokenId: z.string().min(1),
  instanceId: z.uuid(),
});
export type PairMachineResult = z.infer<typeof PairMachineResult>;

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
 * `not-running`: T3 Code isn't found on the machine. `error`: T3 Code refuses the token, with its sentence in `detail`.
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
 * Why a machine's T3 Code can't start a thread now, as a sentence; null when it can (connected), or when that isn't
 * known (not reached since the board started, or a runner from before it reported its T3 Code): the launch then says.
 */
export function machineT3Unavailable(machineName: string, t3: MachineT3Status | null | undefined): string | null {
  const settings = `Settings › Fleet › ${machineName}`;
  switch (t3?.state) {
    case "connected":
      return null;
    case "read-only":
      return `${machineName}'s T3 Code is connected read-only, so it can't start threads: connect it again under ${settings}`;
    case "not-connected":
      return `${machineName}'s T3 Code isn't connected: connect it under ${settings}`;
    case "not-running":
      return `T3 Code isn't running on ${machineName}`;
    case "error":
      return `${machineName}'s T3 Code refused its connection: connect it again under ${settings}`;
    case undefined:
      return null;
  }
}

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
 * shell's PATH (what an ssh session there finds).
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

/**
 * Whether the board can open an ssh session on the machine's way in for terminals (sshRouteOf) without a prompt.
 * `none`: it has no such route. Checked by the board, never by the machine.
 */
export const MachineSshCheck = z.object({
  /** `ssh engine` or `ssh riv@engine:2222`, as the route reads. Null when there is no route. */
  target: z.string().nullable(),
  state: z.enum(["ok", "failing", "unknown", "none"]),
  detail: z.string().nullable(),
  fix: MachineFix.nullable(),
  checkedAt: z.string().nullable(),
});
export type MachineSshCheck = z.infer<typeof MachineSshCheck>;

/** `GET /fleet/status`: what the board shows about a connected machine. */
export const MachineStatus = z.object({
  version: z.string(),
  /** The release platform the runner runs on, `linux-x64` say. */
  platform: z.string(),
  /** Agent runs going on now; an update waits for none. */
  runsInFlight: z.number().int().nonnegative(),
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
 * Where ssh logs in: `host`, `user@host` or a name from `~/.ssh/config`. It becomes an argument to `ssh`, so it
 * can't start with a dash or hold anything a shell or ssh would read as more than a destination.
 */
export const SshTarget = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@:[\]%-]*$/, "A host, user@host or an ssh config name");

const Port = z.number().int().min(1).max(65535);

/** An SSH tunnel (`ssh -N -L`) to the runner's loopback port. */
export const SshMachineRoute = z.object({
  kind: z.literal("ssh"),
  target: SshTarget,
  /** The SSH port, when it isn't 22 or the one in `~/.ssh/config`. */
  port: Port.nullable().default(null),
  /** The port the runner listens on, on its own loopback. */
  remotePort: Port.default(DEFAULT_RUNNER_PORT),
});
export type SshMachineRoute = z.infer<typeof SshMachineRoute>;

/** The runner's own address: its Tailscale address or name over http, or an https URL. */
export const DirectMachineRoute = z.object({
  kind: z.literal("direct"),
  url: z.url().max(500),
});
export type DirectMachineRoute = z.infer<typeof DirectMachineRoute>;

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
export const MachineRoute = z.discriminatedUnion("kind", [SshMachineRoute, DirectMachineRoute, SocketMachineRoute]);
export type MachineRoute = z.infer<typeof MachineRoute>;

/** How a route reads in a sentence: `ssh engine`, the URL, or the connection the machine opens. */
export function machineRouteLabel(route: MachineRoute): string {
  switch (route.kind) {
    case "ssh":
      return `ssh ${route.target}${route.port ? `:${route.port}` : ""}`;
    case "direct":
      return route.url;
    case "socket":
      return "its own connection";
  }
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
 * it but the update request. `unpaired`: reachable, but it no longer accepts this board's token.
 */
export const MachineConnection = z.enum(["connected", "connecting", "unreachable", "needs-update", "unpaired"]);
export type MachineConnection = z.infer<typeof MachineConnection>;

/** A machine this board is connected to, with what was last seen of it and how it is reached now. */
/** A board of the server, as a machine works for it (ADR 0038). */
export const MachineBoardState = z.object({
  id: z.string(),
  name: z.string(),
  /** Whether the machine takes new work from it. Switched off, it still finishes what it holds for it. */
  on: z.boolean(),
  /** What the board set of the machine's limits for itself; null while it goes by the machine's. */
  limits: SailLimitsOverride.nullable(),
});
export type MachineBoardState = z.infer<typeof MachineBoardState>;

/**
 * `PUT /api/fleet/:id/boards/:boardId`: whether the machine works for that board, and the board's own limits on it
 * (null: back to the machine's).
 */
export const MachineBoardInput = z.object({
  on: z.boolean().optional(),
  limits: SailLimitsOverride.nullable().optional(),
});
export type MachineBoardInput = z.infer<typeof MachineBoardInput>;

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
  runsInFlight: z.number().int().nullable(),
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
  /** What it last reported checking beyond logins; null when not known (not reached yet, or an older runner). */
  readiness: z.array(MachineReadinessItem).nullable(),
  /** Whether the board can open an ssh session there, as last checked; null before the first check. */
  ssh: MachineSshCheck.nullable(),
  /**
   * Whether the board can have it fix what it is missing (`prerequisiteFixes`), and what sudo does there, which
   * decides Fix with agent; null for a runner that can't, or one not heard from yet.
   */
  fixes: z.object({ sudo: MachineSudo.nullable() }).nullable(),
  /** Part of the board install on that machine, which updates it (MachineDescriptor.updatesWithApp); never asked to. */
  updatesWithApp: z.boolean(),
  /**
   * A board's own runner (ADR 0017): it clones the projects it is given and uses that board's T3 Code connection. A
   * Cortex's runner updates with its app too, but has folders the user chose and a T3 Code connection of its own.
   */
  clonesProjects: z.boolean(),
  /** The update this board asked for, as the runner last reported it; null when none was asked. */
  update: MachineUpdateState.nullable(),
  /** `older`: the board will update it. `newer`: the board is the one behind. Null when not known. */
  versionState: z.enum(["same", "older", "newer"]).nullable(),
  /** What the user says of the machine, for whoever picks one ("strong GPU"); null without. */
  note: z.string().nullable(),
  /** Whether it starts tasks by itself (its own Sail); null until it has answered. */
  runsSail: z.boolean().nullable(),
  /** The board's projects it has a folder for (ADR 0019), as it last said; null when it hasn't said, or needs none. */
  projectsSetUp: z.array(z.string()).nullable(),
  /** The zone its clock goes by, as it last said: its schedules and quiet hours are in it. Null when it hasn't said. */
  timeZone: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  /**
   * The machine it may be a new install of, going by its name ("engine 2" of "engine"), with why it can't take that
   * one's place now (null when it can). Null when no other has the name.
   */
  replaces: z.object({ id: z.string(), name: z.string(), refusal: z.string().nullable() }).nullable(),
  /** Whether it takes new work from this board (ADR 0038). Switched off, it finishes what it holds for it. */
  worksHere: z.boolean(),
  /** The boards of the server it may work for, this one among them; null on a server with one board. */
  boards: z.array(MachineBoardState).nullable(),
  /** The boards on the machine's own computer, as it last reported them; null until it has (ADR 0038). */
  localBoards: MachineLocalBoards.nullable(),
});
export type Machine = z.infer<typeof Machine>;

const MachineDisplayName = z.string().trim().min(1).max(100);

export const MACHINE_NOTE_MAX = 120;

/**
 * `POST /api/fleet`: connect a machine. `ssh` installs the runner there over SSH and pairs with it; the answer
 * is the install to watch. `code` pairs with a runner already installed, by the code its install script printed.
 */
export const ConnectMachineInput = z.discriminatedUnion("via", [
  z.object({
    via: z.literal("ssh"),
    target: SshTarget,
    port: Port.nullable().optional(),
    /** Also let the runner be reached at its Tailscale address, and add that as a second route. */
    tailscale: z.boolean().default(false),
    name: MachineDisplayName.optional(),
    prefix: MachinePrefix.optional(),
  }),
  z.object({
    via: z.literal("code"),
    /** The runner's address, as its install script printed it. */
    url: z.url().max(500),
    code: z.string().trim().min(1).max(64),
    name: MachineDisplayName.optional(),
    prefix: MachinePrefix.optional(),
  }),
]);
export type ConnectMachineInput = z.infer<typeof ConnectMachineInput>;

export const MachineInstallStepKey = z.enum(["login", "download", "verify", "service", "pair", "connect"]);
export type MachineInstallStepKey = z.infer<typeof MachineInstallStepKey>;

/** The steps of an SSH install, in order, with what each is called while it runs. */
export const MACHINE_INSTALL_STEPS: ReadonlyArray<{ key: MachineInstallStepKey; label: string }> = [
  { key: "login", label: "Log in over SSH" },
  { key: "download", label: "Download the runner" },
  { key: "verify", label: "Check the download" },
  { key: "service", label: "Start the background service" },
  { key: "pair", label: "Pair with this board" },
  { key: "connect", label: "Connect" },
];

/** An install over SSH: started by `POST /api/fleet`, then read until it is done or failed. */
export const MachineInstall = z.object({
  id: z.string(),
  target: z.string(),
  status: z.enum(["running", "done", "failed"]),
  steps: z.array(
    z.object({
      key: MachineInstallStepKey,
      label: z.string(),
      status: z.enum(["pending", "running", "done", "failed"]),
    }),
  ),
  /** What went wrong, in a sentence. */
  error: z.string().nullable(),
  /** The end of what the remote printed, with any pairing code taken out. */
  log: z.string(),
  /** The machine it made, once done. */
  machineId: z.string().nullable(),
});
export type MachineInstall = z.infer<typeof MachineInstall>;

/** What `POST /api/fleet` answers: the machine (`code`) or the install to watch (`ssh`). */
export const ConnectMachineResult = z.object({
  machine: Machine.nullable(),
  install: MachineInstall.nullable(),
});
export type ConnectMachineResult = z.infer<typeof ConnectMachineResult>;

/** `PATCH /api/fleet/:id`. `routes` replaces the list, in the order to try them. */
export const UpdateMachineInput = z.object({
  name: MachineDisplayName.optional(),
  prefix: MachinePrefix.optional(),
  routes: z.array(MachineRoute).min(1).max(8).optional(),
  /** Blank or null takes the note off. */
  note: z
    .string()
    .trim()
    .max(MACHINE_NOTE_MAX)
    .nullable()
    .transform((note) => note || null)
    .optional(),
});
export type UpdateMachineInput = z.infer<typeof UpdateMachineInput>;

/**
 * `POST /api/fleet/:id/replace`: the machine's old install is gone, and the one given takes its place: its name, prefix,
 * settings and tasks (ADR 0031). With the install as well as the machine, so a second click is known for one.
 */
export const ReplaceMachineInput = z.object({ machineId: z.string().min(1), instanceId: z.uuid() });
export type ReplaceMachineInput = z.infer<typeof ReplaceMachineInput>;

/** `POST /api/fleet/:id/pair`: pair again with a machine that dropped this board, by a new code from it. */
export const RepairMachineInput = z.object({ code: z.string().trim().min(1).max(64) });
export type RepairMachineInput = z.infer<typeof RepairMachineInput>;

/** `POST /api/fleet/:id/update`. `now` doesn't wait for the machine's runs to end. */
export const RequestMachineUpdateInput = z.object({ now: z.boolean().default(false) });
export type RequestMachineUpdateInput = z.infer<typeof RequestMachineUpdateInput>;

/** `POST /api/fleet/:id/t3/connect` answers the machine, its status read again, and the runner's warning. */
export const ConnectMachineT3Response = z.object({ machine: Machine, warning: z.string().nullable() });
export type ConnectMachineT3Response = z.infer<typeof ConnectMachineT3Response>;

/** Where a machine connects to this board, for the command its owner runs there. */
export const JoinAddress = z.object({
  /** A cloud server's public address, or a board's on the tailnet; null when the board knows none. */
  url: z.string().nullable(),
  /** Whether another computer gets an answer there: not from a board that listens on its own computer only. */
  listens: z.boolean(),
});
export type JoinAddress = z.infer<typeof JoinAddress>;

/** `GET /api/fleet`. */
export const FleetResponse = z.object({
  machines: z.array(Machine),
  /** Installs over SSH that are running, or ended and not yet dismissed; newest first. */
  installs: z.array(MachineInstall),
  /** The commands to run on a machine the board can't reach over SSH: they install the runner and print a pairing code. */
  installCommand: z.string(),
  installCommandTailscale: z.string(),
  /** Whether this board's version has a release a machine can install: false for one run from source. */
  releaseAvailable: z.boolean(),
  /**
   * The providers something would run on a machine (configuredProviders): the card checks only these. Absent from an
   * older server, which reads as every provider added and on.
   */
  providersInUse: z.array(ProviderId).optional(),
  joinAddress: JoinAddress,
});
export type FleetResponse = z.infer<typeof FleetResponse>;

// --- A board that also runs tasks for another board (docs/features/fleet.md#a-board-that-is-also-a-runner) ---

export const HOSTED_RUNNER_PATH = "/api/runner";
export const HOSTED_RUNNER_PAIRING_PATH = "/api/runner/pairing";
/** `POST`: joins this computer's runner to a board elsewhere with that board's join code (the desktop's Use this computer). */
export const HOSTED_RUNNER_JOIN_PATH = "/api/runner/join";

/** Where the hosted runner listens: this machine only (enough for an SSH tunnel), or the tailnet and LAN too. */
export const HostedRunnerBind = z.enum(["loopback", "private"]);
export type HostedRunnerBind = z.infer<typeof HostedRunnerBind>;

/** "Let other machines run tasks here": stored in this board's settings, never backed up (it is this machine's). */
export const HostedRunnerSetting = z.object({
  enabled: z.boolean().default(false),
  bind: HostedRunnerBind.default("loopback"),
});
export type HostedRunnerSetting = z.infer<typeof HostedRunnerSetting>;

/** `GET /api/runner`: the runner this board hosts for another board, and who it works for. */
export const HostedRunnerStatus = z.object({
  /** The machine's background service runs it (ADR 0027), which switches it on and off instead of this board. */
  service: z.boolean(),
  enabled: z.boolean(),
  bind: HostedRunnerBind,
  /** `failed`: it was on and couldn't start (its port taken, say); `error` says why. */
  state: z.enum(["off", "starting", "running", "failed"]),
  error: z.string().nullable(),
  port: z.number().int(),
  /** The runner's own address on this machine, for an SSH tunnel's far end; null unless running. */
  url: z.string().nullable(),
  /** Its address on the tailnet, when it listens beyond loopback and this machine has one. */
  tailscaleUrl: z.string().nullable(),
  /** The runner's identity, which another board pairs with; null until it has started once. */
  instanceId: z.uuid().nullable(),
  name: z.string().nullable(),
  /** The board it works for; null until one has paired, or the runner connects to one. */
  board: PairedBoard.extend({ pairedAt: z.string().nullable(), lastUsedAt: z.string().nullable() }).nullable(),
  /** Why the connection it opens to that board is down; null when it is up, or the board calls the runner instead. */
  notConnected: z.string().nullable(),
  /** Tasks it holds for that board, which never appear on this one. */
  heldTasks: z.number().int().nonnegative(),
  runsInFlight: z.number().int().nonnegative(),
});
export type HostedRunnerStatus = z.infer<typeof HostedRunnerStatus>;

/**
 * `PATCH /api/runner`. Turning it off stops the runner; what it holds stays in its data dir for when it is back.
 * Stopping or restarting it (a new bind) with runs in flight ends them, so that is refused unless `force` is set.
 */
export const UpdateHostedRunnerInput = z.object({
  enabled: z.boolean().optional(),
  bind: HostedRunnerBind.optional(),
  force: z.boolean().optional(),
});
export type UpdateHostedRunnerInput = z.infer<typeof UpdateHostedRunnerInput>;

/**
 * `POST /api/runner/join`: the board's address and a code from its Add machine (ADR 0031). The runner is switched on
 * first when it is off; one that works for a board already is refused.
 */
export const JoinHostedRunnerInput = z.object({
  url: z.string().trim().min(1).max(2048),
  code: z.string().trim().min(1).max(40),
});
export type JoinHostedRunnerInput = z.infer<typeof JoinHostedRunnerInput>;

/** `POST /api/runner/pairing`: a one-time code for another board's Add machine → By pairing code. */
export const HostedRunnerPairingCode = z.object({
  code: z.string(),
  expiresAt: z.string(),
  /** The addresses to give that board with it: the tailnet one when there is one, else this machine's own. */
  url: z.string(),
  tailscaleUrl: z.string().nullable(),
});
export type HostedRunnerPairingCode = z.infer<typeof HostedRunnerPairingCode>;

/**
 * The `details` of a session error on a machine that a T3 Code thread there would avoid (no ssh route, no tmux, the CLI
 * missing): the web offers to start one, or to connect the machine's T3 Code first.
 */
export const MachineT3Offer = z.object({ t3: z.literal("offer"), machineId: z.string().min(1) });
export type MachineT3Offer = z.infer<typeof MachineT3Offer>;
