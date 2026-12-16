import { z } from "zod";
import { CarriedTask } from "./carriedTask.ts";
import { CopiedProject } from "./copiedProject.ts";
import { ApprovingVersion } from "./approvals.ts";
import { AgentHarness, AgentSessionRef, AgentSessionSnapshot } from "./agentSessions.ts";
import { renamedChangeLogPayload } from "./legacyNames.ts";
import { RepoPrReviewed } from "./repoPrReview.ts";
import { SailRun } from "./sail.ts";
import { ModelChoice } from "./modelProfiles.ts";
import { TaskPrReviewers } from "./prReview.ts";
import { TaskOperationModels } from "./operations.ts";
import { SuggestedModel } from "./modelTiers.ts";
import { FindingSeverity, FindingStatus, ReviewRoundStatus, ReviewTrigger } from "./reviews.ts";
import { NotificationKind } from "./notifications.ts";
import {
  AttentionRequest,
  DueDate,
  EpicDelivery,
  LinkKind,
  PrRef,
  StepStatus,
  TaskKind,
  TaskResolution,
  T3ThreadSnapshot,
  TaskStatus,
  WorkingBranch,
} from "./schemas.ts";

// Working copies and their change log (docs/features/fleet.md#held-tasks): what a board (bridge) and a
// runner exchange about a task the runner holds. The board owns the task; the runner holds a copy of it, orders
// every change to it, and records each as an entry the board applies.

export const FLEET_TASKS_PATH = "/fleet/tasks";
export const FLEET_CHANGES_PATH = "/fleet/changes";
export const FLEET_EDITS_PATH = "/fleet/edits";
export const FLEET_REPLIES_PATH = "/fleet/replies";
/**
 * `PUT`: the tasks the held ones point at, as the board has them now: a blocker finishing on the board is what lets
 * the machine's Sail start the task it blocked.
 */
export const FLEET_REFERENCES_PATH = "/fleet/references";
/** `DELETE`: the board taking a task back. */
export const fleetTaskPath = (taskId: string): string => `${FLEET_TASKS_PATH}/${encodeURIComponent(taskId)}`;

/**
 * The format this version writes log entries in. A runner can hold days of entries while the board updates itself,
 * so **a board reads every format ever written**: raising this needs an upgrader in `CHANGE_LOG_UPGRADERS` from the
 * format before, and the old format's test fixture stays (`workingCopies.test.ts`).
 */
export const CHANGE_LOG_FORMAT = 3;

/** The task's own fields a runner orders changes to. What the board keeps to itself is in fleet.md. */
export const CopiedTaskFields = z.object({
  title: z.string(),
  description: z.string().nullable(),
  planContext: z.string().nullable(),
  status: TaskStatus,
  statusChangedAt: z.string(),
  updatedAt: z.string(),
  resolution: TaskResolution.nullable(),
  resolvedByTaskId: z.string().nullable(),
  autoReview: z.boolean().nullable(),
  reviewModel: ModelChoice.nullable(),
  /** Added after format 2 without raising it: an entry without it leaves the task's as it is. */
  prReviewers: TaskPrReviewers.nullable().optional(),
  /** Added after format 2 without raising it, like prReviewers. */
  operationModels: TaskOperationModels.optional(),
  sail: z.boolean().nullable(),
  autoMerge: z.boolean().nullable(),
  priority: z.boolean(),
  manual: z.boolean(),
  dueDate: DueDate.nullable(),
  attentionRequest: AttentionRequest.nullable(),
  suggestedModel: SuggestedModel.nullable(),
  /** Added after format 3 without raising it, like prReviewers. */
  workingBranch: WorkingBranch.nullable().optional(),
});
export type CopiedTaskFields = z.infer<typeof CopiedTaskFields>;

export const CopiedStep = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string().nullable(),
  status: StepStatus,
  position: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type CopiedStep = z.infer<typeof CopiedStep>;

export const CopiedPhase = z.object({
  id: z.string(),
  title: z.string(),
  position: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  steps: z.array(CopiedStep),
});
export type CopiedPhase = z.infer<typeof CopiedPhase>;

/** A link as stored, without what a poller read of it: each side polls for itself. */
export const CopiedLink = z.object({
  id: z.string(),
  kind: LinkKind,
  url: z.string(),
  label: z.string().nullable(),
  /** The stored ref, as JSON text. */
  ref: z.string().nullable(),
  createdAt: z.string(),
  auto: z.boolean(),
  /**
   * An agent session's status and title as last read, as JSON text. Only for a session that ran on a machine (its
   * ref names one): its files are there, so the board can't read them and takes the machine's word.
   */
  snapshot: z.string().nullable().optional(),
});
export type CopiedLink = z.infer<typeof CopiedLink>;

/** A Logbook entry without its id, which each database gives its own. */
export const CopiedEvent = z.object({
  at: z.string(),
  actor: z.string(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
export type CopiedEvent = z.infer<typeof CopiedEvent>;

export const CopiedFinding = z.object({
  id: z.string(),
  position: z.number().int(),
  severity: FindingSeverity,
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  title: z.string(),
  body: z.string().nullable(),
  suggestion: z.string().nullable(),
  status: FindingStatus,
  resolutionNote: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type CopiedFinding = z.infer<typeof CopiedFinding>;

/** A local review round with its findings: opened and run where the task is held, shown on the board. */
export const CopiedReview = z.object({
  id: z.string(),
  round: z.number().int(),
  cycle: z.number().int(),
  status: ReviewRoundStatus,
  trigger: ReviewTrigger,
  openedBy: z.string(),
  reviewer: z.string().nullable(),
  skill: z.string().nullable(),
  headSha: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  nudgedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  findings: z.array(CopiedFinding),
});
export type CopiedReview = z.infer<typeof CopiedReview>;

/**
 * Tokens a session or a run on the machine used for the task: one stored bucket (a file of a session, a local day, a
 * model), whole, so writing it twice changes nothing.
 */
export const CopiedUsage = z.object({
  harness: AgentHarness,
  sessionId: z.string(),
  sourceFile: z.string(),
  day: z.string(),
  model: z.string(),
  source: z.enum(["transcript", "run_output"]),
  /** Set for a run's own usage (the reviewer's), which no session link leads to. */
  ofTask: z.boolean(),
  purpose: z.string().nullable(),
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite5m: z.number(),
    cacheWrite1h: z.number(),
    requests: z.number().optional(),
  }),
  reportedCostUsd: z.number().nullable(),
});
export type CopiedUsage = z.infer<typeof CopiedUsage>;

/** Everything of a task a runner orders: after each change, the whole of it. */
export const TaskState = z.object({
  task: CopiedTaskFields,
  labels: z.array(z.string()),
  phases: z.array(CopiedPhase),
  links: z.array(CopiedLink),
  /** Ids of the tasks blocking this one, and of those it blocks. */
  blockedBy: z.array(z.string()),
  blocks: z.array(z.string()),
  /** The task's review rounds. Absent from a version that kept them out of the copy: the reader then leaves its own. */
  reviews: z.array(CopiedReview).optional(),
});
export type TaskState = z.infer<typeof TaskState>;

/** What never changes about a task. */
export const TaskIdentity = z.object({
  id: z.string(),
  numberPrefix: z.string(),
  number: z.number().int(),
  kind: TaskKind,
  createdBy: z.string(),
  createdAt: z.string(),
});
export type TaskIdentity = z.infer<typeof TaskIdentity>;

/**
 * A task the held one points at (its epic, a blocker, the task it was closed against) that the runner doesn't hold:
 * enough to show it and to tell whether it still blocks. A runner never changes one.
 */
export const TaskReference = z.object({
  id: z.string(),
  numberPrefix: z.string(),
  number: z.number().int(),
  kind: TaskKind,
  title: z.string(),
  status: TaskStatus,
  archived: z.boolean(),
  /** An epic's delivery and integration branch, which its tasks start from and open their pull requests against. */
  delivery: EpicDelivery.nullable().optional(),
  integrationBranch: z.string().nullable().optional(),
});
export type TaskReference = z.infer<typeof TaskReference>;

// CopiedProject lives apart (copiedProject.ts), so that jobs that carry a task can name it (carriedTask.ts).
export { CopiedProject } from "./copiedProject.ts";

export const ChangeLogKind = z.enum(["state", "created", "released", "run", "notice", "repo_pr"]);
export type ChangeLogKind = z.infer<typeof ChangeLogKind>;

const StatePayload = z.object({
  state: TaskState,
  events: z.array(CopiedEvent),
  /** What the task's sessions and runs on the machine have used so far; absent when the entry says nothing of it. */
  usage: z.array(CopiedUsage).optional(),
  /**
   * The approval (its `at`) an agent on the machine has started under; null for none, and absent without the approval
   * gate. Only the machine can tell: on the board, a task it holds can be moved to In Progress by anyone.
   */
  begun: z.string().nullable().optional(),
});
const CreatedPayload = StatePayload.extend({
  identity: TaskIdentity,
  project: CopiedProject,
  /** The epic the task was put in, when the runner knows one. */
  epicId: z.string().nullable(),
  references: z.array(TaskReference),
});

/**
 * Why the board took a finished task back by itself (fleet.md#handing-a-finished-task-back): it is Done, Won't
 * do (a Done task closed as won't do) or archived.
 */
export const HandBackReason = z.enum(["done", "wont_do", "archived"]);
export type HandBackReason = z.infer<typeof HandBackReason>;

/** A worktree of the task's that the runner kept when it gave the task back: it has work that isn't pushed. */
export const KeptWorktree = z.object({
  path: z.string(),
  /** `dirty`: uncommitted changes; `unpushed`: commits on no branch of `origin`. */
  why: z.enum(["dirty", "unpushed"]),
});
export type KeptWorktree = z.infer<typeof KeptWorktree>;

/**
 * `released` carries the last state, and for a hand-back (added without raising the format, so optional) why, with
 * the worktrees the runner kept when it cleaned up the task's.
 */
const ReleasedPayload = StatePayload.extend({
  handBack: z.object({ reason: HandBackReason, kept: z.array(KeptWorktree) }).optional(),
});

/**
 * `DELETE /fleet/tasks/:id`: the board taking the task back. A board's hand-back of a finished task
 * (`releaseIfIdle` capability) passes `ifIdle`, so the runner refuses (CONFLICT) while a run, job or busy session for
 * the task is going there, and `handBack`, so it removes the task's worktrees it can lose first. `mergedHeads` are
 * the head commits of the task's merged pull requests, comma-separated: a clean worktree whose tip is one of them, or
 * behind one, goes too, though its commits may be on no branch of `origin` any more (a squash merge that deleted it).
 */
export const ReleaseQuery = z.object({
  ifIdle: z.literal("1").optional(),
  handBack: HandBackReason.optional(),
  mergedHeads: z
    .string()
    .regex(/^[0-9a-f]{7,64}(,[0-9a-f]{7,64})*$/)
    .optional(),
});
export type ReleaseQuery = z.infer<typeof ReleaseQuery>;

/**
 * A run the machine's own Sail made (format 2), whole as it stands after the change: the board keeps it under
 * the same id, tagged with the machine. `projectId` is the board's id for the project.
 */
const RunPayload = z.object({ run: SailRun });

/**
 * A notification the machine raised (format 2), which the board raises in its own inbox by its own switches; or one it
 * marked read because its cause went (checks passing, a request cleared), which the board marks read too.
 */
const NoticePayload = z.union([
  z.object({
    notice: z.object({
      kind: NotificationKind,
      taskId: z.string().nullable(),
      title: z.string(),
      body: z.string(),
      dedupeKey: z.string(),
    }),
  }),
  z.object({
    resolve: z.union([z.object({ keyPrefix: z.string() }), z.object({ taskId: z.string(), kind: NotificationKind })]),
  }),
]);

/** A log entry in the current format. */
export const ChangeLogEntry = z.discriminatedUnion("kind", [
  /** The task as it is after a change, with the Logbook entries it wrote. */
  z.object({ kind: z.literal("state"), ...entryBase(), payload: StatePayload }),
  /** A task made on the runner: the board creates it, held by that machine. */
  z.object({ kind: z.literal("created"), ...entryBase(), payload: CreatedPayload }),
  /** The task's last state as the runner gives it back; the board holds it again once this is applied. */
  z.object({
    kind: z.literal("released"),
    ...entryBase(),
    payload: ReleasedPayload,
  }),
  /** A run of the machine's Sail, as it now stands. `taskId` is its task's, or "" for a run with none. */
  z.object({ kind: z.literal("run"), ...entryBase(), payload: RunPayload }),
  /** A notification the machine raised or resolved. `taskId` as for a run. */
  z.object({
    kind: z.literal("notice"),
    ...entryBase(),
    payload: NoticePayload,
  }),
  /**
   * What the machine's Sail did on another person's PR, or how one's wait for the user ended. `taskId` is "". Added
   * without raising the format: only a machine a cloud server gave such work to writes one, and that server reads it.
   */
  z.object({ kind: z.literal("repo_pr"), ...entryBase(), payload: RepoPrReviewed }),
]);
export type ChangeLogEntry = z.infer<typeof ChangeLogEntry>;

function entryBase() {
  return {
    /** The runner's own counter: entries apply in this order, each once. */
    id: z.number().int().positive(),
    taskId: z.string(),
    at: z.string(),
  };
}

/** An entry as it travels and is stored: the payload is read by `readChangeLogEntry`, by its `version`. */
export const StoredChangeLogEntry = z.object({
  id: z.number().int().positive(),
  version: z.number().int().positive(),
  kind: z.string(),
  taskId: z.string(),
  at: z.string(),
  payload: z.unknown(),
});
export type StoredChangeLogEntry = z.infer<typeof StoredChangeLogEntry>;

/**
 * One step per format: `CHANGE_LOG_UPGRADERS[n]` turns a stored entry of format `n` into format `n + 1`. Never
 * remove one: a runner that was offline for a week still sends the old format.
 */
export const CHANGE_LOG_UPGRADERS: Readonly<Record<number, (entry: StoredChangeLogEntry) => StoredChangeLogEntry>> = {
  // Format 2 added the `run` and `notice` kinds; the kinds format 1 had are unchanged.
  1: (entry) => entry,
  // Format 3 has Sail's and the Logbook's present names.
  2: (entry) => ({ ...entry, payload: renamedChangeLogPayload(entry.payload) }),
};

export class ChangeLogFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeLogFormatError";
  }
}

/**
 * A stored entry in the current format, whatever format it was written in. Throws `ChangeLogFormatError` for a
 * format newer than this version knows (the runner is ahead: the board has to update) or an entry it can't read.
 */
export function readChangeLogEntry(stored: StoredChangeLogEntry): ChangeLogEntry {
  if (stored.version > CHANGE_LOG_FORMAT) {
    throw new ChangeLogFormatError(
      `Log entry ${stored.id} is in format ${stored.version}; this version reads up to ${CHANGE_LOG_FORMAT}`,
    );
  }
  let entry = stored;
  while (entry.version < CHANGE_LOG_FORMAT) {
    const upgrade = CHANGE_LOG_UPGRADERS[entry.version];
    if (!upgrade) throw new ChangeLogFormatError(`No reader for log format ${entry.version}`);
    entry = { ...upgrade(entry), version: entry.version + 1 };
  }
  const parsed = ChangeLogEntry.safeParse(entry);
  if (!parsed.success) {
    throw new ChangeLogFormatError(`Log entry ${stored.id} can't be read: ${parsed.error.issues[0]?.message ?? ""}`);
  }
  return parsed.data;
}

/**
 * What a machine given another machine's task starts from (fleet.md#handover-branches): a fresh branch at what `origin`
 * has of the old one.
 */
export const HandoverFork = z.object({
  /** The machine that had the task, for the sentences. */
  from: z.string(),
  /** The branches its work may be on, likeliest first: the first one `origin` has is forked. */
  branches: z.array(z.string()),
  /**
   * The task's open pull requests from branches of this repository. The one from the branch that is forked has its place
   * taken by a new one from the fresh branch; any other stays as it is, its branch too.
   */
  pullRequests: z.array(z.object({ linkId: z.string(), url: z.string(), branch: z.string() })),
  /** What the task's merged pull requests ended at: a branch still there has nothing left to go on with. */
  mergedHeads: z.array(z.string()),
});
export type HandoverFork = z.infer<typeof HandoverFork>;

/** The owner's approval as a machine gets it (approvals.ts): null for a task that has none. */
export const CopiedApproval = z.object({
  /** What the task says on the board: a machine whose agent changed it meanwhile doesn't take this for a yes to that. */
  content: z.string(),
  /** When the owner said yes, which tells a new yes from the one the machine knows. */
  at: z.string(),
  /** The task changed after it started, so what it says now isn't what was approved. */
  drifted: z.boolean(),
  /** An agent started on what was approved, on this machine or the one that had the task before. */
  begun: z.boolean(),
});
export type CopiedApproval = z.infer<typeof CopiedApproval>;

/** `POST /fleet/tasks`: the board handing a task over. */
export const HandOverRequest = z.object({
  identity: TaskIdentity,
  project: CopiedProject,
  epicId: z.string().nullable(),
  state: TaskState,
  /** The task's recent Logbook entries, oldest first, so an agent on the runner reads the same handover notes. */
  events: z.array(CopiedEvent),
  references: z.array(TaskReference),
  /**
   * The task's finished Sail runs, so the machine's engine knows what was done (a head already reviewed, the
   * rounds and fix attempts used). Absent from a board from before Sail ran on machines.
   */
  runs: z.array(SailRun).optional(),
  /**
   * The board sets each project's folder on the machine (ADR 0019), so a runner may refuse a project that has none.
   * Absent from a board from before that, which a runner with `checkouts` refuses, saying to update the board.
   */
  checkouts: z.boolean().optional(),
  /** What the board calls the machine, for the sentences the machine answers with; its own name otherwise. */
  machineName: z.string().max(100).optional(),
  /** Absent from a board without the approval gate. */
  approval: CopiedApproval.nullable().optional(),
  /** Set when the task is taken over from another machine (the `reassign` capability). */
  fork: HandoverFork.optional(),
  /**
   * The board picked this machine for a task on Any machine (ADR 0039): it asks the board for the go-ahead (`goAhead`)
   * before it first starts the task, and starts nothing on it without one.
   */
  goAhead: z.boolean().optional(),
});
export type HandOverRequest = z.infer<typeof HandOverRequest>;

/**
 * `GET`: a `TaskCodeState` (runOn.ts) for a task the machine holds. `POST` a `CodeStateRequest`: the same for a task
 * Cortex sends with the request (ADR 0042), with the newest commit on each of its branches too.
 */
export const fleetTaskCodePath = (taskId: string): string => `${fleetTaskPath(taskId)}/code`;

/** Cortex asking a machine what of a task's code it has (Orchestrate's machine_status): the machine keeps no copy. */
export const CodeStateRequest = z.object({
  carried: CarriedTask,
  /** The worktrees of the task's runs there, as Cortex recorded them: the machine's runs for it carry no task. */
  worktrees: z.array(z.string()).default([]),
});
export type CodeStateRequest = z.infer<typeof CodeStateRequest>;

/** `POST`: stop what works on a task here (fleet.md#stopping-a-running-task). Answers a `StoppedWork`. */
export const fleetTaskStopPath = (taskId: string): string => `${fleetTaskPath(taskId)}/stop`;

/** What a stop ended on the machine asked, each as a short phrase, and what it couldn't or wouldn't end. */
export const StoppedWork = z.object({
  stopped: z.array(z.string()),
  left: z.array(z.string()),
});
export type StoppedWork = z.infer<typeof StoppedWork>;

/**
 * `POST`: the board tells a machine it lost a task (fleet.md#the-old-machine-gives-up): it stops what works on it and
 * pushes what it hadn't, each to the branch that work was on. Answers a `GaveUp`. The copy stays until the `DELETE`
 * that follows, so an answer that got lost can be asked for again.
 */
export const fleetTaskGiveUpPath = (taskId: string): string => `${fleetTaskPath(taskId)}/give-up`;

export const GaveUp = StoppedWork.extend({
  /** The same each time it is asked about one loss, so the board writes it down once. */
  id: z.string(),
  pushed: z.array(
    z.object({
      branch: z.string(),
      /** Newest first, at most 20 of them. */
      commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
      count: z.number().int().positive(),
    }),
  ),
  /** The branches its work there goes to, pushed or not, the one to go on from first. */
  branches: z.array(z.string()),
  /** Work that stays on the machine, with where and why. */
  kept: z.array(
    z.object({
      path: z.string(),
      branch: z.string().nullable(),
      /** `diverged`: `origin`'s branch has commits this one doesn't, and nothing is overwritten. */
      why: z.enum(["diverged", "uncommitted", "failed"]),
      detail: z.string(),
    }),
  ),
});
export type GaveUp = z.infer<typeof GaveUp>;

/** `POST /api/tasks/:id/reassign`: the machine that takes the task over from the one holding it. */
export const ReassignInput = z.object({ machineId: z.string().min(1) });
export type ReassignInput = z.infer<typeof ReassignInput>;

/** `PUT /fleet/references`. */
export const ReferencesUpdate = z.object({
  references: z.array(TaskReference),
  /**
   * The epic each held task is in on the board, by task id; null for none. The board's to decide, so a task's state
   * never carries it. Missing from a board before it: that says nothing about any task's epic.
   */
  epics: z.record(z.string(), z.string().nullable()).optional(),
});
export type ReferencesUpdate = z.infer<typeof ReferencesUpdate>;

/** The runner's log position: what the board has applied once it reaches `head`. */
export const LogPosition = z.object({ head: z.number().int().nonnegative() });
export type LogPosition = z.infer<typeof LogPosition>;

/** What a runner may ask of its board, carried back on the board's own poll, also over a connection the runner opened. */
export const BridgeRequestMethod = z.enum([
  "allocateNumber",
  "callTool",
  "callRunTool",
  "findRunPr",
  "goAhead",
  // Over a runner's connection to a Cortex only (ADR 0042): one of a task's images, for an agent on the machine to open,
  // and which task a reference names, for a machine that works for several boards.
  "attachment",
  "findTask",
]);
export type BridgeRequestMethod = z.infer<typeof BridgeRequestMethod>;

export const BridgeRequest = z.object({
  id: z.string(),
  method: z.string(),
  params: z.unknown(),
});
export type BridgeRequest = z.infer<typeof BridgeRequest>;

/** `POST /fleet/replies`: the board's answer to a `BridgeRequest`. */
export const BridgeReply = z.object({
  id: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
export type BridgeReply = z.infer<typeof BridgeReply>;

/** Whether the machine may first start a task the board picked it for (ADR 0039). */
export const GoAheadParams = z.object({ taskId: z.string() });
export type GoAheadParams = z.infer<typeof GoAheadParams>;

/** The board's answer: yes while the machine still holds the task, else no with why. */
export const GoAheadReply = z.object({ given: z.boolean(), why: z.string().optional() });
export type GoAheadReply = z.infer<typeof GoAheadReply>;

/** An image file an agent on a machine named by its path there, read by the machine and sent with its call. */
export const CarriedFile = z.object({
  /** The path the agent gave, which the call's arguments still name. */
  path: z.string(),
  filename: z.string(),
  mime: z.string(),
  /** The file's bytes, base64. */
  data: z.string(),
});
export type CarriedFile = z.infer<typeof CarriedFile>;

/**
 * A tool call a runner passes to its board: for a task it doesn't hold, or, to a Cortex, every call (ADR 0042), with
 * the image files its arguments name by path on the machine.
 */
export const CallToolParams = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  actor: z.string().optional(),
  files: z.array(CarriedFile).optional(),
  /**
   * For `link` of a session the board opened in a terminal on the machine (Codex): the tmux session the machine found
   * for it. Beside the arguments, which an agent fills in, so only the machine says it.
   */
  tmux: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  /**
   * The git remote `origin` the machine read for each folder it named in the arguments, by that folder. Beside the
   * arguments, as an agent may name another project's repository from a folder with none of its own.
   */
  origins: z.record(z.string(), z.string()).optional(),
});
export type CallToolParams = z.infer<typeof CallToolParams>;

export const CallToolReply = z.object({ text: z.string(), isError: z.boolean() });
export type CallToolReply = z.infer<typeof CallToolReply>;

/**
 * In a Cortex's reply to a machine's call, where a task's image is named (`<prefix><id>`): the machine fetches it
 * (`attachment`) and names the file it saved instead, since its agents can't sign in to Cortex to download it.
 */
export const MACHINE_IMAGE_PREFIX = "cortex-image:";

/** `attachment`: one of the board's images. */
export const AttachmentParams = z.object({ id: z.string() });
export type AttachmentParams = z.infer<typeof AttachmentParams>;

export const AttachmentReply = z.object({ filename: z.string(), mime: z.string(), data: z.string() });
export type AttachmentReply = z.infer<typeof AttachmentReply>;

/** `findTask`: the task a reference ("#12", "E7", an id) names on the board, if any. */
export const FindTaskParams = z.object({ ref: z.string() });
export type FindTaskParams = z.infer<typeof FindTaskParams>;

export const FoundTaskReply = z.object({ id: z.string(), title: z.string(), label: z.string() }).nullable();
export type FoundTaskReply = z.infer<typeof FoundTaskReply>;

/**
 * A call to one of the board tools of a run a cloud server sent here for no held task (ADR 0032). It says only which
 * run: what that run may do, and in which project, is the server's to know.
 */
export const CallRunToolParams = z.object({
  runId: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
});
export type CallRunToolParams = z.infer<typeof CallRunToolParams>;

/** Asks which pull request `pr` names, of those the tasks of the run's project link. */
export const FindRunPrParams = z.object({ runId: z.string(), pr: z.string() });
export type FindRunPrParams = z.infer<typeof FindRunPrParams>;

/** A pull request a run may read, and the task that links it. */
export const RunPr = z.object({ ref: PrRef, url: z.string(), task: z.string() });
export type RunPr = z.infer<typeof RunPr>;

/** `GET /fleet/changes?after=<id>&wait=<ms>`: the query. */
export const ChangesQuery = z.object({
  /** The last entry the board applied: everything up to it is dropped from the runner's log. */
  after: z.coerce.number().int().nonnegative().default(0),
  /** How long to hold the answer while there is nothing to say, at most 25 seconds. */
  wait: z.coerce.number().int().min(0).max(25_000).default(0),
  /** The log the cursor belongs to; a runner whose log is another one starts the board from the beginning. */
  epoch: z.string().optional(),
  /** The machine's prefix on this board and the highest number the board has seen it give out. */
  prefix: z.string().optional(),
  counter: z.coerce.number().int().nonnegative().optional(),
});
export type ChangesQuery = z.infer<typeof ChangesQuery>;

export const ChangesResponse = z.object({
  /** Names this runner's log: a new one after its database was replaced, when its ids start again. */
  epoch: z.string(),
  head: z.number().int().nonnegative(),
  entries: z.array(StoredChangeLogEntry),
  requests: z.array(BridgeRequest),
  /** Ids of every task the runner holds now. */
  held: z.array(z.string()),
  /**
   * Those of them it was told to give up (fleet.md#the-old-machine-gives-up), on which it starts nothing: the board says
   * so when one stays after all. Absent from a runner from before a task could be reassigned.
   */
  leaving: z.array(z.string()).optional(),
  /**
   * The board's Sail as the runner has it: the revision it last took (null when it never got one) and whether
   * it is paused. Absent from a runner from before Sail ran on machines.
   */
  sail: z.object({ revision: z.string().nullable(), paused: z.boolean() }).optional(),
  /**
   * The revision of the board's settings the runner last took (`PUT /fleet/settings`); null when it has none. Absent
   * from a runner from before it kept one.
   */
  settingsRevision: z.string().nullable().optional(),
});
export type ChangesResponse = z.infer<typeof ChangesResponse>;

/** The edits a board passes on for a task a machine holds. Each names a service call; `args` are its arguments. */
export const HeldEditOp = z.enum([
  "tasks.update",
  "tasks.move",
  "tasks.close",
  "tasks.addNote",
  "plans.setPlan",
  "plans.updatePlan",
  "plans.addPhase",
  "plans.updatePhase",
  "plans.deletePhase",
  "plans.addSteps",
  "plans.updateStep",
  "plans.moveStep",
  "plans.deleteStep",
  "links.add",
  "links.remove",
  "links.unlink",
  "attention.request",
  "attention.clear",
  "reviews.openRound",
  "reviews.submit",
  "reviews.resolveFinding",
  // A run the machine's own Sail made, retried or its flag dismissed on the board: the machine's engine owns it.
  "sail.retry",
  "sail.dismiss",
  // A session Orchestrate asked for on the board (start_task_session): the machine's own Task sessions starts it.
  "taskSessions.request",
  // The owner approved the task, or its approval was cancelled: nothing changes but the `approval` the request carries.
  "approvals.changed",
]);
export type HeldEditOp = z.infer<typeof HeldEditOp>;

/** `POST /fleet/edits`: one edit made on the board to a task the runner holds. */
export const HeldEditRequest = z.object({
  /** The board's id for the edit, so one sent twice is applied once. */
  id: z.string(),
  taskId: z.string(),
  op: HeldEditOp,
  args: z.array(z.unknown()),
  /** The ids the board gave what the edit made (steps, links), in order, so both sides name them the same. */
  ids: z.array(z.string()),
  /** Tasks the edit points at that the runner may not have. */
  references: z.array(TaskReference),
  /** Whether the task is approved now, with the edit made; absent from a board without the approval gate. */
  approval: CopiedApproval.nullable().optional(),
});
export type HeldEditRequest = z.infer<typeof HeldEditRequest>;

export const HeldEditResult = z.object({
  /** False when the runner refused the edit as the task stands there; `error` says why. */
  applied: z.boolean(),
  error: z.string().nullable(),
  /** The log position that carries the edit's outcome. */
  head: z.number().int().nonnegative(),
});
export type HeldEditResult = z.infer<typeof HeldEditResult>;

/** `POST /api/tasks/:id/hold`. */
export const HandOverInput = z.object({ machineId: z.string().min(1), approving: ApprovingVersion.optional() });
export type HandOverInput = z.infer<typeof HandOverInput>;

/** `DELETE /api/tasks/:id/hold`. */
export const ReleaseInput = z.object({
  /** Take the task back without the machine: what it changed and the board hasn't seen goes in the Logbook later. */
  force: z.boolean().optional(),
});
export type ReleaseInput = z.infer<typeof ReleaseInput>;

/**
 * The body of Cortex's stop and give-up of a task on a machine (`/fleet/tasks/:id/stop`, `/give-up`): the task, which
 * the machine has no copy of. A board on a computer sends none, for a task the machine holds.
 */
export const CarriedTaskBody = z.object({ carried: CarriedTask.optional() });
export type CarriedTaskBody = z.infer<typeof CarriedTaskBody>;

/**
 * Cortex telling a machine a task it ran there is finished, or runs elsewhere now (`/fleet/tasks/:id/clean`): it removes
 * the worktrees it made for the task that hold nothing to lose, and answers the ones it kept.
 */
export const CleanTaskRequest = z.object({
  carried: CarriedTask,
  /** What the task's merged pull requests ended at: a worktree whose work is in one is removed too. */
  mergedHeads: z.array(z.string()).default([]),
  /** The worktrees of the task's runs there, as Cortex recorded them: the machine's runs for it carry no task. */
  worktrees: z.array(z.string()).default([]),
});
export type CleanTaskRequest = z.infer<typeof CleanTaskRequest>;

/** `POST` a `CleanTaskRequest`; answers a `CleanedTask`. */
export const fleetTaskCleanPath = (taskId: string): string => `${fleetTaskPath(taskId)}/clean`;

export const CleanedTask = z.object({ kept: z.array(KeptWorktree) });
export type CleanedTask = z.infer<typeof CleanedTask>;

/**
 * Cortex asking a machine how the sessions and T3 Code threads it started for Cortex's tasks are doing
 * (`POST /fleet/links/status`, ADR 0042): with no copy there, nothing else brings their status back. Each is read there
 * as the machine's own pollers would; one it can't read is left out of the answer.
 */
export const LinkStatusRequest = z.object({
  sessions: z.array(AgentSessionRef).max(500),
  /** T3 Code thread ids in the machine's own T3 Code. */
  threads: z.array(z.string().min(1).max(200)).max(500),
});
export type LinkStatusRequest = z.infer<typeof LinkStatusRequest>;

export const fleetLinkStatusPath = "/fleet/links/status";

export const LinkStatusReply = z.object({
  sessions: z.array(z.object({ sessionId: z.string(), snapshot: AgentSessionSnapshot })),
  threads: z.array(z.object({ threadId: z.string(), snapshot: T3ThreadSnapshot })),
});
export type LinkStatusReply = z.infer<typeof LinkStatusReply>;
