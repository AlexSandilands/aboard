import { z } from "zod";
import { AgentHarness, AgentSessionRef, LaunchToken } from "./agentSessions.ts";
import { ModelChoice } from "./modelProfiles.ts";
import { ProviderId } from "./providers.ts";
import { SuggestedModel } from "./modelTiers.ts";
import { CliEffort } from "./modelTiers.ts";
import { AgentCliStatus, CliModel, SessionPermissions } from "./sessionLaunch.ts";
import { StartT3ThreadInput, T3LaunchWorkspace, T3RuntimeMode } from "./t3Launch.ts";

// Work a board has a connected machine do for a task it holds (docs/features/fleet.md#work-on-the-machine):
// a headless run, a custom automation's command or script. The board starts a job and reads it until it ends; the
// machine keeps it in memory, and a run's outcome also in its record of the run, so a board that restarts can read a
// run's job again (fleet.md#after-a-restart).

export const FLEET_JOBS_PATH = "/fleet/jobs";
/**
 * `GET`: a job's state. `DELETE`: the board has the outcome, so the machine may forget it; a task-less job still
 * running is cancelled, its processes killed.
 */
export const fleetJobPath = (jobId: string): string => `${FLEET_JOBS_PATH}/${encodeURIComponent(jobId)}`;
/** `PUT`: the settings of the board the machine works by (which model reviews, how many rounds). */
export const FLEET_SETTINGS_PATH = "/fleet/settings";
/** `POST`: a page of the transcript of a session that ran on the machine. */
export const FLEET_TRANSCRIPT_PATH = "/fleet/transcript";
/**
 * `PUT /fleet/attachments/:id`: one of a held task's pasted images, sent with the hand-over. `GET` with `?taskId=`:
 * an image attached on the machine to a task it holds, or held until lately, which the board copies back.
 */
export const FLEET_ATTACHMENTS_PATH = "/fleet/attachments";
export const fleetAttachmentPath = (id: string): string => `${FLEET_ATTACHMENTS_PATH}/${encodeURIComponent(id)}`;
/** The header a runner names a served image's file in (encoded with `encodeURIComponent`). */
export const MACHINE_ATTACHMENT_FILENAME_HEADER = "x-attachment-filename";

export const MachineJobKind = z.enum(["run", "shell", "script"]);
export type MachineJobKind = z.infer<typeof MachineJobKind>;

/** `POST /fleet/jobs`. Sending the same id again starts nothing: the answer is the job as it stands. */
export const MachineJobRequest = z.object({
  /** The board's id for the job (a run's id), so a request sent twice starts one job. */
  id: z.string().min(1),
  kind: z.string(),
  /** The held task the job is for. */
  taskId: z.string().min(1),
  params: z.unknown(),
});
export type MachineJobRequest = z.infer<typeof MachineJobRequest>;

/**
 * Where a task-less job runs on the machine: its user's home folder, or its checkout of one of the board's projects
 * (named by the board's id for it). A machine with no checkout of that project refuses the job.
 */
export const MachineOperationTarget = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("machine") }),
  z.object({ scope: z.literal("project"), projectId: z.string().min(1) }),
]);
export type MachineOperationTarget = z.infer<typeof MachineOperationTarget>;

/** The `kind` of a task-less job: one of the operations the machine knows, by its id. */
export const MACHINE_OPERATION_KIND = "operation";
/** The longest a task-less job may run, whatever its operation asks. */
export const MAX_OPERATION_TIMEOUT_MS = 60 * 60_000;

/**
 * `POST /fleet/jobs` for work that belongs to no task (docs/features/fleet.md#jobs-without-a-task): a
 * project's clone, a prerequisite's fix, a project's checks. The board names an operation the machine has
 * registered and its arguments, never a command line; the machine checks both before anything runs. Sent only to a
 * machine with `tasklessJobs`.
 */
export const MachineOperationRequest = z.object({
  id: z.string().min(1),
  kind: z.literal(MACHINE_OPERATION_KIND),
  target: MachineOperationTarget,
  operation: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
    .max(100),
  args: z.record(z.string(), z.unknown()).default({}),
  /** When the machine stops it, killing everything it started. */
  timeoutMs: z.number().int().positive().max(MAX_OPERATION_TIMEOUT_MS),
});
export type MachineOperationRequest = z.infer<typeof MachineOperationRequest>;

/**
 * What both sides know of an operation: its id, where it may run, the arguments it takes and how long it may run.
 * The board checks the arguments before it sends them and the machine again before it runs them; the machine pairs
 * each one with what it does (`integrations/fleet/operations.ts`).
 */
export interface MachineOperationSpec<Args extends z.ZodType = z.ZodType> {
  id: string;
  scopes: ReadonlyArray<MachineOperationTarget["scope"]>;
  args: Args;
  /** How long it may run unless the board asks for less; at most MAX_OPERATION_TIMEOUT_MS. */
  timeoutMs: number;
}

export const defineMachineOperation = <Args extends z.ZodType>(
  spec: MachineOperationSpec<Args>,
): MachineOperationSpec<Args> => spec;

/** Why a job failed. `name` and the fields after it carry the errors a board's automations branch on. */
export const MachineJobError = z.object({
  message: z.string(),
  name: z.string().optional(),
  head: z.string().optional(),
  moved: z.boolean().optional(),
});
export type MachineJobError = z.infer<typeof MachineJobError>;

export const MachineJobState = z.object({
  id: z.string(),
  /**
   * `unknown`: the machine has no such job (it restarted since, or never got it). `cancelled`: the board cancelled it
   * (only a task-less job can be).
   */
  state: z.enum(["running", "done", "failed", "cancelled", "unknown"]),
  /** What the job recorded as it went (a run's session, worktree, model), after the `after` asked for. */
  updates: z.array(z.object({ seq: z.number().int().positive(), patch: z.record(z.string(), z.unknown()) })),
  result: z.unknown().optional(),
  error: MachineJobError.optional(),
  /**
   * With `unknown`: false when the machine never ran a job by that id (it has no record of the run), so nothing was
   * done. Absent from a machine that can't tell (an older version): it may have run.
   */
  started: z.boolean().optional(),
});
export type MachineJobState = z.infer<typeof MachineJobState>;

/** `GET /fleet/jobs/:id?after=<seq>&wait=<ms>`. */
export const MachineJobQuery = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  wait: z.coerce.number().int().min(0).max(25_000).default(0),
});
export type MachineJobQuery = z.infer<typeof MachineJobQuery>;

/** `PUT /fleet/settings`: the board's settings a machine works by, as the board has them. Unknown keys are dropped. */
export const MachineSettingsInput = z.object({
  settings: z.record(z.string(), z.unknown()),
  /**
   * Names what was sent, for the machine to report back with its log (`ChangesResponse.settingsRevision`), so a
   * machine that lost them (its database replaced) is sent them again. Absent from an older board.
   */
  revision: z.string().optional(),
  /**
   * The providers something would run on the machine (configuredProviders), which its readiness checks look at; a
   * provider this machine doesn't know is dropped. Absent from an older board: the machine then checks every provider
   * added and on.
   */
  configuredProviders: z
    .array(z.unknown())
    .optional()
    .transform((list) => list?.flatMap((id) => ProviderId.safeParse(id).data ?? [])),
});
export type MachineSettingsInput = z.infer<typeof MachineSettingsInput>;

/** `POST /fleet/transcript`: a session that ran on the machine, by its id and the folder it ran in. */
export const MachineTranscriptRequest = z.object({
  // Both become parts of a path under the harness's folder: a UUID and an absolute folder, as a session link has them.
  sessionId: AgentSessionRef.shape.sessionId,
  cwd: AgentSessionRef.shape.cwd,
  offset: z.number().int().nonnegative().default(0),
});
export type MachineTranscriptRequest = z.infer<typeof MachineTranscriptRequest>;

/**
 * `POST /fleet/t3`: the board acting in the machine's own T3 Code for a task the machine holds
 * (docs/features/fleet.md#t3-code-on-the-machine). The machine finds its T3 as a board finds its own, and
 * links a thread it starts to its copy of the task, which reaches the board through the change log.
 */
export const FLEET_T3_PATH = "/fleet/t3";
export const MachineT3Request = z.discriminatedUnion("op", [
  /** The launch dialog's models, projects and branches, from the machine's T3. */
  z.object({ op: z.literal("options"), taskId: z.string().min(1), choice: ModelChoice.optional() }),
  /**
   * The same for a task the machine doesn't hold yet, by the board's id for its project (`launchHandOver`): the board
   * hands the task over only once a session is started from them (ADR 0020). `task` is what of it picks the model.
   */
  z.object({
    op: z.literal("projectOptions"),
    projectId: z.string().min(1),
    task: z.object({ labels: z.array(z.string()), suggestedModel: SuggestedModel.nullable() }),
    choice: ModelChoice.optional(),
  }),
  /** Starts a thread from the dialog and links it. Answers the link. */
  z.object({ op: z.literal("start"), taskId: z.string().min(1), input: StartT3ThreadInput, actor: z.string() }),
  /**
   * Starts a thread without the dialog (a custom hand-off), on the choice the board made. Answers what the board's
   * `launchTaskThread` does.
   */
  z.object({
    op: z.literal("launch"),
    taskId: z.string().min(1),
    input: z.object({
      prompt: z.string().min(1),
      commandId: z.string().min(1),
      title: z.string().optional(),
      followUp: z.boolean().optional(),
      work: z.boolean(),
      modelChoice: ModelChoice.optional(),
      defaultModel: z.boolean().optional(),
      baseRef: z.string().optional(),
      startFromOrigin: z.boolean().optional(),
      maxRuntimeMode: T3RuntimeMode.optional(),
      /** A custom hand-off's own workspace: the checkout or an existing worktree, never a new one (that is the default). */
      workspace: T3LaunchWorkspace.optional(),
    }),
    actor: z.string(),
  }),
  /** Posts a message into one of the task's threads. */
  z.object({
    op: z.literal("message"),
    taskId: z.string().min(1),
    linkId: z.string().min(1),
    text: z.string().min(1),
    commandId: z.string().min(1),
  }),
]);
export type MachineT3Request = z.infer<typeof MachineT3Request>;

/**
 * `POST /fleet/sessions`: the board starting a CLI session in a terminal of its own that reaches the machine over
 * SSH. The machine makes the session's folder (a worktree, or its checkout of the project) and links the session to
 * its copy of the task; the board then opens `ssh` and tmux there (docs/features/agent-sessions.md#on-a-machine).
 * With `start`, a cloud board's, the machine starts the CLI itself in a detached tmux session (`detachedSessions`).
 */
export const FLEET_SESSIONS_PATH = "/fleet/sessions";
export const MachineSessionRequest = z.object({
  taskId: z.string().min(1),
  harness: AgentHarness,
  /** The id the board picked, for a CLI that takes one; null for one that picks its own (Codex), which links itself. */
  sessionId: AgentSessionRef.shape.sessionId.nullable(),
  label: z.string().min(1).max(200),
  /** The tmux session the board opens it in, recorded on the session's link so it is found again. */
  tmux: AgentSessionRef.shape.tmux,
  /**
   * For a session that links itself: the token its prompt gives it for the link call, which the machine finds this
   * terminal by. Sent only to a machine with `launchTokens`.
   */
  launch: LaunchToken.optional(),
  /** A new worktree from a base (`origin/<branch>` or a branch name, read from origin after a fetch), or the checkout. */
  workspace: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("new_worktree"), baseRef: z.string().min(1).max(250).nullable() }),
    z.object({ mode: z.literal("current") }),
  ]),
  actor: z.string(),
  /**
   * Has the machine start the CLI itself, in the tmux session `tmux` names, detached, for a board with no terminal to
   * open it in (a cloud board). The machine builds the command from these, with its own CLI on its own PATH.
   */
  start: z
    .object({
      model: CliModel.nullable(),
      effort: CliEffort.nullable(),
      permissions: SessionPermissions,
      prompt: z.string().min(1).max(110_000),
    })
    .optional(),
});
export type MachineSessionRequest = z.infer<typeof MachineSessionRequest>;

export const MachineSessionResult = z.object({
  /** The folder on the machine the session runs in. */
  cwd: z.string(),
  branch: z.string().nullable(),
  /** The link the machine made; null when the CLI links itself. */
  linkId: z.string().nullable(),
});
export type MachineSessionResult = z.infer<typeof MachineSessionResult>;

/**
 * `POST /fleet/sessions/detached`, for a board with no terminal (a cloud board), from a machine with
 * `detachedSessions`: what its launch dialog offers on the machine, and opening a session the machine started again.
 */
export const FLEET_DETACHED_SESSIONS_PATH = "/fleet/sessions/detached";
export const MachineDetachedSessionRequest = z.discriminatedUnion("op", [
  /**
   * The project's folder on the machine and its branches, and whether each CLI can start there. By the board's
   * project id, as a task the machine doesn't hold yet is handed over only once the session starts (ADR 0020).
   */
  z.object({ op: z.literal("options"), projectId: z.string().min(1) }),
  /** Opens a session it holds the task of again: left as it is while it runs in tmux, resumed there once it ended. */
  z.object({ op: z.literal("open"), taskId: z.string().min(1), linkId: z.string().min(1) }),
]);
export type MachineDetachedSessionRequest = z.infer<typeof MachineDetachedSessionRequest>;

export const MachineSessionOptions = z.object({
  workspaceRoot: z.string(),
  isRepo: z.boolean(),
  branches: z.array(z.string()),
  defaultBaseRef: z.string().nullable(),
  clis: z.array(AgentCliStatus),
});
export type MachineSessionOptions = z.infer<typeof MachineSessionOptions>;

export const MachineSessionOpened = z.object({
  /** `running`: it was still going there; `resumed`: it had ended and runs again. */
  state: z.enum(["running", "resumed"]),
  tmux: z.string(),
});
export type MachineSessionOpened = z.infer<typeof MachineSessionOpened>;
