import { z } from "zod";
import { AgentHarness, AgentSessionRef, LaunchToken } from "../providers/agentSessions.ts";
import { CarriedTask } from "./carriedTask.ts";
import { CopiedProject } from "./copiedProject.ts";
import { ModelChoice } from "../providers/modelProfiles.ts";
import { ProviderId } from "../providers/providers.ts";
import { SuggestedModel } from "../providers/modelTiers.ts";
import { CliEffort } from "../providers/modelTiers.ts";
import { AgentCliStatus, CliModel, SessionPermissions } from "../providers/sessionLaunch.ts";
import { PlanTaskIds } from "../planPrompt.ts";
import { StartT3ThreadInput, T3LaunchWorkspace, T3RuntimeMode } from "../providers/t3Launch.ts";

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

/** Why a job failed. `name` and the fields after it carry the errors a board's automations branch on. */
export const MachineJobError = z.object({
  message: z.string(),
  name: z.string().optional(),
  head: z.string().optional(),
  moved: z.boolean().optional(),
  /**
   * A `RunAbandonedError` that gives Start planned's entry back (`giveBack`; sail.md, Start planned tasks). Named for
   * the first reason that did, and kept so: machines on earlier versions carry it back under this name.
   */
  liveAgent: z.boolean().optional(),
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
  /**
   * Where each provider's CLI is on this machine, as set from the board (`providerReports`): a path, or null where the
   * board cleared it (its name on PATH). A provider not listed, or all of them when this is absent, keeps the path the
   * machine has.
   */
  cliPaths: z
    .record(z.string(), z.unknown())
    .optional()
    .transform((paths) =>
      paths === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(paths).flatMap(([id, path]): [string, string | null][] =>
              !ProviderId.safeParse(id).success
                ? []
                : path === null || (typeof path === "string" && !path.trim())
                  ? [[id, null]]
                  : typeof path === "string"
                    ? [[id, path.trim()]]
                    : [],
            ),
          ),
    ),
  /**
   * Whether the machine shares its session history (`Machine.shareSessions`): off, it refuses to serve a transcript
   * (`FLEET_TRANSCRIPT_PATH`) whoever asks. Absent keeps what the machine has.
   */
  shareSessions: z.boolean().optional(),
  /**
   * Whether the machine's agents are offered approve_task (`Machine.passesOnYes`). It only lists the tool: Cortex decides
   * at each call. Absent keeps what the machine has.
   */
  passesOnYes: z.boolean().optional(),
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
 * From a Cortex, whose tasks a machine keeps no copy of (ADR 0042): the task the request is for. The machine reads it
 * from this, and answers the thread or session it started for Cortex to link (`CarriedThread`, `session`).
 */
const carried = CarriedTask.optional();
/**
 * The task's count when Cortex sent a start the user asked for (a thread, a message, a session): the machine starts it
 * only under a start lease at that count, as a job (ADR 0048), checked again right before it starts.
 */
const startFence = z.number().int().nonnegative().optional();

/**
 * `POST /fleet/t3`: Cortex acting in the machine's own T3 Code (docs/features/fleet.md#t3-code-on-the-machine): the
 * launch dialog's project options, asked before any hand-over with the project (a folder project's folder too), and a
 * start for a task the machine holds, answered with the thread it started, which Cortex links.
 */
export const FLEET_T3_PATH = "/fleet/t3";
export const MachineT3Request = z.discriminatedUnion("op", [
  /** The launch dialog's models, projects and branches, from the machine's T3. */
  z.object({
    op: z.literal("options"),
    taskId: z.string().min(1),
    choice: ModelChoice.optional(),
    carried,
  }),
  /**
   * The same for a task the machine doesn't hold yet, by the board's id for its project (`launchHandOver`): the board
   * hands the task over only once a session is started from them (ADR 0020). `task` is what of it picks the model.
   */
  z.object({
    op: z.literal("projectOptions"),
    projectId: z.string().min(1),
    task: z.object({ labels: z.array(z.string()), suggestedModel: SuggestedModel.nullable() }),
    choice: ModelChoice.optional(),
    /**
     * A project keyed by a folder on the machine, with no repository: so a machine that has run none of its tasks yet
     * maps it there first.
     */
    project: CopiedProject.optional(),
  }),
  /** Starts a thread from the dialog and links it. Answers the link. */
  z.object({
    op: z.literal("start"),
    taskId: z.string().min(1),
    input: StartT3ThreadInput,
    actor: z.string(),
    carried,
    fence: startFence,
  }),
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
    carried,
    fence: startFence,
  }),
  /**
   * One planning thread for several of a project's tasks, in the project's own folder (ADR 0064). By the board's project
   * id, as the machine needn't hold any of them: nothing is handed over, so there is no start lease either. Answers the
   * thread, which Cortex links to every task.
   */
  z.object({
    op: z.literal("plan"),
    projectId: z.string().min(1),
    /** As for `projectOptions`. */
    project: CopiedProject.optional(),
    /** The tasks' ids, for the machine to link the thread to as well, in case its answer is lost. */
    taskIds: PlanTaskIds,
    input: StartT3ThreadInput.pick({
      commandId: true,
      threadId: true,
      prompt: true,
      modelSelection: true,
      runtimeMode: true,
    }).extend({ title: z.string().min(1).max(300) }),
    actor: z.string(),
  }),
  /** Its T3 Code's models and favorites, for no task: the board's model pickers (`t3Catalog`). */
  z.object({ op: z.literal("catalog") }),
  /** Posts a message into one of the task's threads. */
  z.object({
    op: z.literal("message"),
    taskId: z.string().min(1),
    linkId: z.string().min(1),
    text: z.string().min(1),
    commandId: z.string().min(1),
    carried,
    fence: startFence,
  }),
]);
export type MachineT3Request = z.infer<typeof MachineT3Request>;

/** What a CLI the machine starts itself is started with; it builds the command, with its own CLI on its own PATH. */
const sessionStart = z.object({
  model: CliModel.nullable(),
  effort: CliEffort.nullable(),
  permissions: SessionPermissions,
  prompt: z.string().min(1).max(110_000),
});

/**
 * `POST /fleet/sessions`: Cortex starting a CLI session on the machine. The machine makes the session's folder (a
 * worktree, or its checkout of the project, or a folder project's own folder where it isn't a git repository) and, with `start`, starts the CLI itself in a detached tmux session
 * (`detachedSessions`, docs/features/agent-sessions.md#on-a-machine).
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
   * open it in (a cloud board).
   */
  start: sessionStart.optional(),
  carried,
  fence: startFence,
});
export type MachineSessionRequest = z.infer<typeof MachineSessionRequest>;

export const MachineSessionResult = z.object({
  /** The folder on the machine the session runs in. */
  cwd: z.string(),
  branch: z.string().nullable(),
  /** The link the machine made; null when the CLI links itself, or for a carried task. */
  linkId: z.string().nullable(),
  /**
   * For a carried task: the session the board picked the id of, which the machine can't link on a task it has no copy
   * of, so Cortex links it. Null when the CLI links itself (through Cortex), absent otherwise.
   */
  session: AgentSessionRef.nullable().optional(),
});
export type MachineSessionResult = z.infer<typeof MachineSessionResult>;

/**
 * `POST /fleet/sessions/detached`, for a board with no terminal (a cloud board), from a machine with
 * `detachedSessions`: what its launch dialog offers on the machine, opening a session the machine started again, and a
 * planning session for several tasks.
 */
export const FLEET_DETACHED_SESSIONS_PATH = "/fleet/sessions/detached";
export const MachineDetachedSessionRequest = z.discriminatedUnion("op", [
  /**
   * The project's folder on the machine and its branches, and whether each CLI can start there. By the board's
   * project id, as a task the machine doesn't hold yet is handed over only once the session starts (ADR 0020).
   */
  z.object({
    op: z.literal("options"),
    projectId: z.string().min(1),
    /** As for `projectOptions` of `/fleet/t3`: a folder project the machine may not have mapped yet. */
    project: CopiedProject.optional(),
  }),
  /** Opens a session it holds the task of again: left as it is while it runs in tmux, resumed there once it ended. */
  z.object({
    op: z.literal("open"),
    taskId: z.string().min(1),
    linkId: z.string().min(1),
    carried,
    fence: startFence,
  }),
  /** One planning session for several of a project's tasks, as `plan` of `/fleet/t3`. Answers `MachineSessionResult`. */
  z.object({
    op: z.literal("plan"),
    projectId: z.string().min(1),
    project: CopiedProject.optional(),
    taskIds: PlanTaskIds,
    harness: AgentHarness,
    /** As for `MachineSessionRequest`: null for a CLI that picks its own, which links itself to every task. */
    sessionId: AgentSessionRef.shape.sessionId.nullable(),
    label: z.string().min(1).max(200),
    tmux: AgentSessionRef.shape.tmux.unwrap(),
    launch: LaunchToken.optional(),
    start: sessionStart,
    actor: z.string(),
  }),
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
