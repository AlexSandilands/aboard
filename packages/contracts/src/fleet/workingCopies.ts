import { z } from "zod";
import { BoardId } from "../boards.ts";
import { CarriedTask } from "./carriedTask.ts";
import { ApprovingVersion } from "../access/approvals.ts";
import { AgentSessionRef, AgentSessionSnapshot } from "../providers/agentSessions.ts";
import { renamedChangeLogPayload } from "../legacyNames.ts";
import { RepoPrReviewed } from "../reviews/repoPrReview.ts";
import { SailRun } from "../sail/sail.ts";
import { NotificationKind } from "../notifications.ts";
import { PrRef, T3ThreadSnapshot, TaskLink } from "../schemas.ts";

// What a board and a runner exchange (docs/features/fleet.md): the runner's change log of what its own Sail did and the
// notifications it raised, which the board reads, and the board's calls about a task that runs there. A runner keeps no
// copy of the board's tasks: each call about one carries the task (`CarriedTask`).

export const FLEET_TASKS_PATH = "/fleet/tasks";
/**
 * `GET`: each task's fence count the machine refuses below (fleet.md#the-dispatch-fence), a `FenceFloors`. A board
 * reads it before it first sends a start there, and raises its own counts to them. `POST` a `FenceFloors`: the losses
 * Cortex owes the machine, sent as each connection opens, before any start grant on it (ADR 0048).
 */
export const FLEET_FENCES_PATH = "/fleet/fences";
export const FLEET_CHANGES_PATH = "/fleet/changes";
export const fleetTaskPath = (taskId: string): string => `${FLEET_TASKS_PATH}/${encodeURIComponent(taskId)}`;

/**
 * The format this version writes log entries in. A runner can hold days of entries while the board updates itself,
 * so **a board reads every format ever written**: raising this needs an upgrader in `CHANGE_LOG_UPGRADERS` from the
 * format before, and the old format's test fixture stays (`workingCopies.test.ts`).
 */
export const CHANGE_LOG_FORMAT = 3;

// CopiedProject lives apart (copiedProject.ts), so that jobs that carry a task can name it (carriedTask.ts).
export { CopiedProject } from "./copiedProject.ts";

/**
 * Why the board took a finished task back from its machine by itself (fleet.md#handing-a-finished-task-back): it is
 * Done, Won't do (a Done task closed as won't do) or archived.
 */
export const HandBackReason = z.enum(["done", "wont_do", "archived"]);
export type HandBackReason = z.infer<typeof HandBackReason>;

/** A worktree of the task's that the runner kept when it cleaned up after it: it has work that isn't pushed. */
export const KeptWorktree = z.object({
  path: z.string(),
  /** `dirty`: uncommitted changes; `unpushed`: commits on no branch of `origin`. */
  why: z.enum(["dirty", "unpushed"]),
});
export type KeptWorktree = z.infer<typeof KeptWorktree>;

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
 * `POST` a `CodeStateRequest`: a `TaskCodeState` (runOn.ts) for a task Cortex sends with the request (ADR 0042), with the
 * newest commit on each of its branches.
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
 * `POST` a `CarriedTaskBody`: the board tells a machine it lost a task (fleet.md#the-old-machine-gives-up): it stops
 * what works on it and pushes what it hadn't, each to the branch that work was on. Answers a `GaveUp`.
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

/**
 * What a runner may ask of its Cortex, over the connection the runner opened (ADR 0042): a tool call, a run's tool call
 * or pull request, one of a task's images for an agent on the machine to open, and which task a reference names, for a
 * machine that works for several boards, which board a call is for, which boards there are, a task's links as they are now,
 * for a machine stopping what works on it, and whether a start Cortex sent may still launch its agent.
 */
export const BridgeRequestMethod = z.enum([
  "callTool",
  "callRunTool",
  "findRunPr",
  "attachment",
  "findTask",
  "chooseBoard",
  "boards",
  "taskLinks",
  "startCheck",
  "startGrant",
]);
export type BridgeRequestMethod = z.infer<typeof BridgeRequestMethod>;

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
  /**
   * The name the agent's MCP client gave the machine (`initialize`, else its User-Agent), which says which harness it
   * is: Cortex asks it to link its own session by it.
   */
  client: z.string().max(128).optional(),
  /**
   * The machine offers this agent approve_task, so Cortex tells it how to use it. Absent from a runner that has no such tool,
   * and for a run Sail started without a thread. It allows nothing: the machine's credential does (ADR 0056).
   */
  offersApproval: z.boolean().optional(),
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

/**
 * `chooseBoard`: which board an agent's call on a machine is for. Asked of the server, not of one of its boards, once
 * it says it answers (`choosesBoard` in its welcome). Which machine asks is the connection's to say, never the call's.
 */
export const ChooseBoardParams = z.object({
  /** The tool called: one that only reads may be answered by the default board. */
  tool: z.string(),
  /** The board it names, by name or id, which wins over everything else it names. */
  board: z.string().optional(),
  /** The machine's tools take `board`. One from before that leaves it out, and a refusal then asks for an id instead. */
  takesBoard: z.boolean().optional(),
  /** The tasks it names, which say whose it is before the project does. */
  tasks: z.array(z.string()),
  /** The project it names, in its own words. */
  place: z.object({
    projectId: z.string().optional(),
    repository: z.string().optional(),
    /** The folder as its project is keyed by it: its checkout's root (a worktree's main one), and that one's `origin`. */
    folder: z.object({ path: z.string(), origin: z.string().nullable() }).optional(),
  }),
  /** The boards whose store on the machine has the project or folder it names, by id; null for the machine's first store. */
  matched: z.array(z.string().nullable()),
});
export type ChooseBoardParams = z.infer<typeof ChooseBoardParams>;

/**
 * The store of the board it is for (null: the machine's first), with the line that says which board the answer is from
 * while the server has several; or the refusal to answer the agent with. `byBoard` says it went by the `board` the call
 * names: a server from before that argument leaves it out, having gone by the rest of the call.
 */
export const ChooseBoardReply = z.union([
  z.object({ store: BoardId.nullable(), line: z.string().optional(), byBoard: z.boolean().optional() }),
  z.object({ refused: z.string() }),
]);
export type ChooseBoardReply = z.infer<typeof ChooseBoardReply>;

/**
 * `boards`: the server's boards in one line, as an agent that connects is told of them; null while it has only one, and
 * agents are told nothing of boards. Asked of the server, as `chooseBoard` is.
 */
export const BoardsReply = z.object({ names: z.string().nullable() });
export type BoardsReply = z.infer<typeof BoardsReply>;

/**
 * `taskLinks`: a task's links as Cortex has them now. A machine stopping what works on a task it was carried reads them,
 * so a thread started there during a run, and linked only after the task was sent, is stopped too.
 */
export const TaskLinksParams = z.object({ taskId: z.string() });
export type TaskLinksParams = z.infer<typeof TaskLinksParams>;

export const TaskLinksReply = z.object({ links: z.array(TaskLink) });
export type TaskLinksReply = z.infer<typeof TaskLinksReply>;

/**
 * `startCheck`: a machine asking Cortex, right before it launches the agent of a start Cortex sent it (run `runId`),
 * whether it still may. `refusal` says why not, null when it may (docs/features/sail.md (Start planned tasks)).
 */
export const StartCheckParams = z.object({ runId: z.string() });
export type StartCheckParams = z.infer<typeof StartCheckParams>;
export const StartCheckReply = z.object({
  refusal: z.string().nullable(),
  /**
   * Start planned gives its entry back: the task itself can't be started just now. Named for the first such reason, an
   * agent at work, and kept so: a machine on an earlier version carries it into its job's error (`MachineJobError`).
   */
  liveAgent: z.boolean().optional(),
});
export type StartCheckReply = z.infer<typeof StartCheckReply>;

/**
 * How long a start grant holds on the machine (ADR 0048), from when the machine *sent* its ask: a late answer never
 * stretches it. Cortex counts it from when it answered, with `START_GRANT_SLACK_MS` on top for the two clocks' drift,
 * before it takes a grant it gave as over.
 */
export const START_GRANT_MS = 2 * 60_000;
export const START_GRANT_SLACK_MS = 10_000;

/**
 * `startGrant`: a machine asking Cortex, before each step that starts a task's work (a worktree, a process, a thread),
 * for leave to start job `jobId` of task `taskId`, which Cortex sent at fence count `fence` (ADR 0048). `runId` for a run.
 */
export const StartGrantParams = z.object({
  taskId: z.string(),
  fence: z.number().int().nonnegative(),
  jobId: z.string(),
  runId: z.string().optional(),
});
export type StartGrantParams = z.infer<typeof StartGrantParams>;
/**
 * Granted, or refused with why. `retryAt`: the refusal is for now only (the task is moving to this machine and the one it
 * leaves hasn't answered yet, or Cortex is still telling this connection what the machine lost): ask again then.
 */
export const StartGrantReply = z.discriminatedUnion("granted", [
  z.object({ granted: z.literal(true) }),
  z.object({ granted: z.literal(false), refusal: z.string(), retryAt: z.string().nullable() }),
]);
export type StartGrantReply = z.infer<typeof StartGrantReply>;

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
});
export type ChangesQuery = z.infer<typeof ChangesQuery>;

export const ChangesResponse = z.object({
  /** Names this runner's log: a new one after its database was replaced, when its ids start again. */
  epoch: z.string(),
  head: z.number().int().nonnegative(),
  entries: z.array(StoredChangeLogEntry),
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

/** `POST /api/tasks/:id/hold`. */
export const HandOverInput = z.object({ machineId: z.string().min(1), approving: ApprovingVersion.optional() });
export type HandOverInput = z.infer<typeof HandOverInput>;

/** `DELETE /api/tasks/:id/hold`. */
export const ReleaseInput = z.object({
  /** Take the task back without waiting for the machine, which is told to stop and push once it is reached. */
  force: z.boolean().optional(),
});
export type ReleaseInput = z.infer<typeof ReleaseInput>;

/**
 * The body of a board's stop and give-up of a task on a machine (`/fleet/tasks/:id/stop`, `/give-up`): the task, which
 * the machine has no copy of.
 */
export const CarriedTaskBody = z.object({ carried: CarriedTask });

/**
 * A stop (`/fleet/tasks/:id/stop`): the carried task, and the task's fence count at the stop, below which nothing sent
 * for it starts there any more, however late it comes (fleet.md#the-dispatch-fence).
 */
export const StopTaskBody = CarriedTaskBody.extend({ fence: z.number().int().nonnegative().optional() });
export type StopTaskBody = z.infer<typeof StopTaskBody>;

/**
 * A give-up (`fleetTaskGiveUpPath`): the carried task, and the task's fence count when Cortex took it from the machine,
 * which then refuses what was sent for the task before (fleet.md#the-dispatch-fence). With no task, one no longer on the
 * board (deleted, or gone with a restore): the machine stops what works on it by its id, and pushes nothing. `links`:
 * what to stop there beside the task's own, as they were before a restore replaced them.
 */
export const GiveUpBody = z.object({
  carried: CarriedTask.optional(),
  fence: z.number().int().nonnegative().optional(),
  links: z.array(TaskLink).optional(),
});
export type GiveUpBody = z.infer<typeof GiveUpBody>;

/**
 * The highest fence count a board takes from a machine (fleet.md#the-dispatch-fence): far more than any task is moved
 * or stopped, and far below where its arithmetic stops being exact. One above is passed over, never counted on.
 */
export const FENCE_LIMIT = 2 ** 31;

/**
 * The highest count a board counts to by itself: past it a stop or a loss can't be a count of its own (its arithmetic
 * stops being exact), so the board refuses to move it on, and sends nothing under it. From `FENCE_LIMIT` there are
 * some 9e15 steps of room, which no task uses.
 */
export const FENCE_COUNT_MAX = Number.MAX_SAFE_INTEGER - 1;

/**
 * `FLEET_FENCES_PATH`'s answer, and what Cortex `POST`s there as a connection opens (ADR 0048): each loss the machine is
 * owed, by its count, which it keeps before it answers, as it does a give-up's.
 */
export const FenceFloors = z.object({
  fences: z.array(z.object({ taskId: z.string(), below: z.number().int().nonnegative() })),
});
export type FenceFloors = z.infer<typeof FenceFloors>;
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
  /**
   * Only the worktrees whose work is in `mergedHeads` go, for a task still open there: its other worktrees may be for a
   * PR still open, which an idle thread will come back to.
   */
  onlyMerged: z.boolean().default(false),
});
export type CleanTaskRequest = z.infer<typeof CleanTaskRequest>;

/** `POST` a `CleanTaskRequest`; answers a `CleanedTask`. */
export const fleetTaskCleanPath = (taskId: string): string => `${fleetTaskPath(taskId)}/clean`;

export const CleanedTask = z.object({ kept: z.array(KeptWorktree) });
export type CleanedTask = z.infer<typeof CleanedTask>;

/** How many sessions, and how many threads, one `LinkStatusRequest` takes. */
export const LINK_STATUS_MAX = 500;

/**
 * Cortex asking a machine how the sessions and T3 Code threads it started for Cortex's tasks are doing
 * (`POST /fleet/links/status`, ADR 0042): with no copy there, nothing else brings their status back. Each is read there
 * as the machine's own pollers would; one it can't read is left out of the answer.
 */
export const LinkStatusRequest = z.object({
  sessions: z.array(AgentSessionRef).max(LINK_STATUS_MAX),
  /** T3 Code thread ids in the machine's own T3 Code. */
  threads: z.array(z.string().min(1).max(200)).max(LINK_STATUS_MAX),
  /**
   * Those of `threads` whose task is out for review (`outForReview`), which the machine can't know, having no tasks: one
   * that only waits there takes none of its places.
   */
  reviewing: z.array(z.string().min(1).max(200)).max(LINK_STATUS_MAX).optional(),
  /** Also say of each session whether the machine has it at all (`found`), which takes a search of its files. */
  find: z.boolean().optional(),
});
export type LinkStatusRequest = z.infer<typeof LinkStatusRequest>;

export const fleetLinkStatusPath = "/fleet/links/status";

export const LinkStatusReply = z.object({
  /** `found`, when asked: a session the machine never had reads as not running too. */
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      /** Whose session it is, as two harnesses may use one id. Missing from a runner before `find`. */
      harness: AgentSessionRef.shape.harness.optional(),
      snapshot: AgentSessionSnapshot,
      found: z.boolean().optional(),
    }),
  ),
  threads: z.array(z.object({ threadId: z.string(), snapshot: T3ThreadSnapshot })),
  /** The T3 Code environment they are in, as another's may have the same ids. Missing from a runner before `find`. */
  environmentId: z.string().optional(),
  /** Its T3 Code couldn't be asked, so a thread left out says nothing. */
  threadsUnread: z.boolean().optional(),
});
export type LinkStatusReply = z.infer<typeof LinkStatusReply>;
