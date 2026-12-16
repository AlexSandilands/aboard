import {
  type AttentionRequest,
  SAIL_ACTIVE_STATUSES,
  ChangeLogFormatError,
  isRetried,
  isRunningSession,
  isWaitingSession,
  unretiredKey,
  readChangeLogEntry,
  taskLabel,
  taskNumberValue,
  type ChangeLogEntry,
  type ChangesResponse,
  type CopiedEvent,
  type GaveUp,
  type HandoverFork,
  type AgentSessionSnapshot,
  type T3ThreadSnapshot,
  type RepoPrReviewed,
  type SailRun,
  type CopiedUsage,
  type HandOverRequest,
  type NotifyInput,
  type RunMachine,
  type HeldEditResult,
  type TaskDetail,
  type ReferencesUpdate,
  type Requester,
  type TaskState,
} from "@repo/contracts";
import type { HeldEditRecord, HoldRecord, LostHoldRecord, ReplacedHoldRecord } from "../db/repos/holds.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import type { RanOnRecord, TaskRecord } from "../db/repos/tasks.ts";
import { AppError, notFound } from "../errors.ts";
import { positionAmong, type Core, type Effects } from "./core.ts";
import { syncEpicStatus } from "./tasks.ts";
import {
  blankTask,
  copiedEvent,
  identityOf,
  readTaskState,
  referenceOf,
  referencedIds,
  writeTaskState,
} from "./taskState.ts";
import { lateChanges } from "./lateUpdates.ts";
import type { ApprovalsService } from "./approvals.ts";
import { asRequester } from "./requester.ts";
import type { ResolveMatch } from "./notifications.ts";
import { folderFor } from "../integrations/fleet/repositoryOf.ts";
import type { ProjectsService } from "./types.ts";

// A board's side of held tasks (docs/features/fleet.md#held-tasks): which machine holds which task, how
// far each machine's change log has been applied, and the edits made here that a machine hasn't taken yet.

/** How much of a task's Logbook goes with it, so an agent on the machine reads the same handover notes. */
const HANDOVER_EVENTS = 50;
/** How many of a task's finished Sail runs go with it: Review PRs and Fix PRs count rounds and attempts by them. */
const HANDOVER_RUNS = 500;
/** Who refuses an edit in the Logbook: the board, on the machine's word. */
const BOARD_ACTOR = "board";

/** What a machine tells the board is its own doing, or an agent's there: never the owner's. */
export const machineRequester = (machine: Pick<MachineRecord, "id" | "name">): Requester => ({
  kind: "runner",
  id: machine.id,
  name: machine.name,
});

/** Where a task ran, as the task keeps it (fleet.md#where-a-task-ran). */
const ranOnOf = (machine: MachineRecord): RanOnRecord => ({
  machineId: machine.id,
  name: machine.name,
  prefix: machine.prefix,
});

/** The flag on a started task whose machine was replaced. A question an agent had asked stays readable under it. */
const lostWork = (
  machine: string,
  branch: string | null,
  standing: AttentionRequest | null,
  requestedAt: string,
): AttentionRequest => ({
  actor: BOARD_ACTOR,
  requestedAt,
  message:
    `${machine} was replaced by a new install, so work on this that was never pushed is gone. It goes on there from ` +
    `${branch ? `what was last pushed to ${branch}` : "what was last pushed, if anything was"}, ` +
    "on a new branch, once its project is set up there. Sail is off for it and nothing starts by itself: look at what " +
    "is there, then start it again." +
    (standing ? `\n\n${standing.actor} had asked: ${standing.message}` : ""),
});

/** Where the board is in a machine's log, and what the machine numbers tasks with. */
export interface MachinePosition {
  epoch: string | null;
  appliedLogId: number;
  prefix: string;
  /** The highest number seen under the prefix. */
  counter: number;
}

export interface ApplyResult {
  /** Entries applied by this call. */
  applied: number;
  appliedLogId: number;
  /** Tasks the machine says it holds that this board didn't hand it: it is told to drop them. */
  stray: string[];
  /** Set when an entry couldn't be read; everything before it was applied and the position stays there. */
  error: string | null;
  /** The machine has entries this answer didn't carry: read again. */
  more: boolean;
}

export interface HoldsService {
  get(taskId: string): HoldRecord | null;
  forMachine(machineId: string): HoldRecord[];
  /**
   * What to send a machine to hand it the task. Throws VALIDATION for a task that can't be handed over (an epic, a
   * manual or archived task) and CONFLICT for one already held, unless by `from`: the machine it is taken over from,
   * which keeps the hold until `confirm`. `remote` is the project's repository, read by the caller.
   */
  prepare(
    taskId: string,
    machineId: string,
    remote: { remote: string; remoteUrl: string } | null,
    opts?: { forRun?: string; from?: string; fork?: HandoverFork },
  ): HandOverRequest;
  /**
   * Records that the machine took the task, at `head` of its log: what it logged about the task before that is from
   * an earlier hold. Throws CONFLICT when the task is no longer as `sent` (the state `prepare` read): the machine's
   * copy is then stale, and the caller takes it back. With `from`, the hold moves from that machine in the same write,
   * and what that one still says of the task is refused from then on (`lost`).
   */
  confirm(
    taskId: string,
    machineId: string,
    sent: TaskState,
    head: number,
    actor: string,
    opts?: { from?: string; forked?: boolean },
  ): TaskDetail;
  /**
   * Cortex's hand-over (ADR 0042): records that the task runs on the machine from now on, with no copy behind the hold
   * and nothing sent. With `from`, it moves there from that machine at once; the caller has that one stop and push.
   * Refused as `prepare` refuses.
   */
  place(taskId: string, machineId: string, actor: string, opts?: { forRun?: string; from?: string }): TaskDetail;
  /**
   * Cortex's take-back: ends a hold with no copy behind it, so nothing comes back from the machine. `why` goes in the
   * Logbook. Nothing for a task no machine holds.
   */
  unplace(taskId: string, actor: string, why?: Record<string, unknown>): void;
  /**
   * On Cortex, the tasks the machine no longer has and hasn't been told to stop and push yet (`lost` until its report
   * comes): a take-back or a move while it was away, or that it didn't answer (ADR 0042).
   */
  toGiveUp(machineId: string): string[];
  /**
   * Takes a task back without its machine. What the machine changed and the board hasn't applied isn't: it is written in
   * the Logbook once the machine is heard from (`lost`).
   */
  forceRelease(taskId: string, actor: string): void;
  /**
   * The machines that lost the task and may still push to the branch it is on, the latest first: until it goes on on a
   * fresh one, or they have given it up.
   */
  unforked(taskId: string): LostHoldRecord[];
  /**
   * The machine's install is being replaced: what the old one held comes back as the board last knew it, still set to
   * run there. A started task has Sail turned off, is flagged for what the old install never pushed, and waits to go to
   * the new one on a fork (`replacedOn`). The rest is as it was before the machine had it.
   */
  comeBackReplaced(machineId: string, actor: string): void;
  /** The task was with an install that was replaced, and hasn't gone on on a fresh branch since; null otherwise. */
  replaced(taskId: string): ReplacedHoldRecord | null;
  /** Those that go to the machine's new install by themselves. */
  replacedOn(machineId: string): ReplacedHoldRecord[];
  /** The machine's loss of the task, until it has given its copy up; null when it didn't lose it. */
  lost(taskId: string, machineId: string): LostHoldRecord | null;
  /**
   * The machines that lost the task (taken back by force) and haven't let go of it yet, the oldest first: their agent or
   * Sail may still be at work on it, so the board's own Sail keeps off it (ADR 0034). The wait ends when the machine
   * gives its copy up and releases it, its log no longer has the task, or it is removed; never by time.
   */
  lettingGo(taskId: string): Array<{ machineId: string; machineName: string; lostAt: string }>;
  /**
   * The machines a task was moved or taken from that still have to be told to stop and push it (`toGiveUp`). On Cortex
   * only, where nothing else waits for them: the task went on at once, so only a new pick on Any machine keeps off them.
   */
  stillToTell(taskId: string): string[];
  /**
   * Writes down what the machine did when it was told it lost the task, or as it made way for a reassign that failed
   * (it still holds the task then). Once per report for a loss; nothing to say, nothing written.
   */
  gaveUp(taskId: string, machineId: string, report: GaveUp): void;
  /** Remembers the branch a held task's work is on there, as origin has it. Nothing for a task the machine doesn't hold. */
  seenOnBranch(taskId: string, machineId: string, branch: string): void;
  position(machineId: string): MachinePosition;
  /**
   * Applies a machine's log entries in order, each once, in one write. `projectByRemote` maps a repository to this
   * board's project for it, for tasks made on the machine in a project the board didn't name.
   */
  apply(
    machineId: string,
    response: Pick<ChangesResponse, "epoch" | "head" | "entries" | "held">,
    projectByRemote?: ReadonlyMap<string, string>,
  ): ApplyResult;
  /** The machine's edits that haven't reached it, in the order they were made. */
  pendingEdits(machineId: string): HeldEditRecord[];
  /** The tasks the machine's held ones point at that it doesn't hold, as they stand here, and each held one's epic. */
  referencesFor(machineId: string): ReferencesUpdate;
  /** Records the machine's answer to an edit: taken, or refused as the task stands there. */
  settleEdit(editId: string, result: HeldEditResult): void;
  /** The next of the board's own task numbers, for a task a machine is making. */
  allocateNumber(): number;
  /** Throws CONFLICT when one of the tasks is held, since `what` can't be done to it while a machine orders it. */
  assertNotHeld(taskIds: readonly string[], what: string): void;
}

export function createHoldsService(
  core: Core,
  deps: {
    projects: ProjectsService;
    /** Who is merging the task's pull request now (mergeClaims), or null: a task mid-merge isn't handed over. */
    merging?: (taskId: string) => string | null;
    approvals: Pick<ApprovalsService, "assertApproved" | "toMachine" | "replayed">;
    detail: (id: string) => TaskDetail;
    /** Keeps what a machine read of a held task's token usage, inside the write that applies its entry. */
    keepUsage: (machineId: string, taskId: string, rows: readonly CopiedUsage[]) => void;
    /** Keeps a run the machine's own Sail made, inside the write that applies its entry. */
    keepRun?: (run: SailRun, machine: RunMachine) => void;
    /** Keeps what the machine's Sail did on another person's PR, inside the write that applies its entry. */
    keepRepoPr?: (reviewed: RepoPrReviewed, machineId: string) => void;
    /** Raises a notification the machine raised, by this board's switches. */
    notify?: (input: NotifyInput) => void;
    /** Marks read what the machine marked read. */
    resolve?: (match: ResolveMatch) => void;
    /** Ends a machine's runs the board has going, when nothing on the machine will end them any more. */
    endMachineRuns?: (machineId: string, error: string, taskId?: string) => void;
    /** An automation's title, for saying which run stops a hand-over. */
    automationTitle?: (key: string) => string;
    /** Takes back the session requests the board passed to the machine for the task, once its hold ends. */
    takeBackRequests?: (taskId: string, machineId: string, opts: { forced: boolean }) => void;
    /**
     * False on Cortex, whose machines keep no copies (ADR 0042): a hold says only where the task runs, and stays when a
     * machine's database is replaced.
     */
    copies?: boolean;
  },
): HoldsService {
  const { repos } = core;
  const holds = repos.holds;

  const machineOf = (id: string): MachineRecord => {
    const machine = repos.fleet.get(id);
    if (!machine) throw notFound("Machine", id);
    return machine;
  };
  const taskOf = (id: string): TaskRecord => {
    const task = repos.tasks.get(id);
    if (!task) throw notFound("Task", id);
    return task;
  };
  /** Refuses a hand-over while the task's PR is being merged here: the machine would find it merged under it. */
  const notMerging = (task: TaskRecord): void => {
    const by = deps.merging?.(task.id);
    if (by)
      throw new AppError("CONFLICT", `${taskLabel(task)} is being merged by ${by}; hand it over once that's done`);
  };

  /** Gives a retried run its key back (the machine refused the retry), unless another run has taken it since. */
  const unretire = (runId: string): void => {
    const run = repos.sailRuns.get(runId);
    if (!run || !isRetried(run.dedupeKey)) return;
    const dedupeKey = unretiredKey(run.dedupeKey);
    if (repos.sailRuns.exists(run.automation, dedupeKey, run.dryRun)) return;
    // A failed run on a task was flagged until the retry lifted it; nothing redoes it now, so the flag stands again.
    const needsAttention = run.needsAttention || (run.status === "failed" && run.taskId !== null && !run.dismissedAt);
    repos.sailRuns.update({ ...run, dedupeKey, needsAttention, updatedAt: core.now().toISOString() });
  };

  /**
   * The machine's sessions on the task are read there and reach the board only with its changes to the task, which end
   * with the hold. One that still says it runs would say so for good, so it becomes unknown: the board can't tell.
   */
  const forgetMachineSessions = (taskId: string, instanceId: string): void => {
    for (const row of repos.links.forTasks([taskId])) {
      if ((row.kind !== "agent_session" && row.kind !== "t3_thread") || !row.ref_json || !row.snapshot_json) continue;
      try {
        const ref = JSON.parse(row.ref_json) as { machine?: { id?: unknown }; harness?: unknown; sessionId?: unknown };
        if (row.kind === "t3_thread") {
          // A thread in the machine's T3 Code, read there too.
          if (ref.machine?.id !== instanceId) continue;
          const thread = JSON.parse(row.snapshot_json) as T3ThreadSnapshot;
          repos.links.setSnapshot(row.id, JSON.stringify({ ...thread, status: "idle" }), core.now().toISOString());
          deps.resolve?.({ keyPrefix: `waiting:${row.id}:` });
          continue;
        }
        const snapshot = JSON.parse(row.snapshot_json) as AgentSessionSnapshot;
        if (ref.machine?.id !== instanceId || !isRunningSession(snapshot.status)) continue;
        const { lastActivityAt: _waitedSince, ...rest } = snapshot;
        repos.links.setSnapshot(row.id, JSON.stringify({ ...rest, status: "unknown" }), core.now().toISOString());
        // Nor can the board tell it still waits: what it said of the wait is over (links.ts notifyOnChange).
        if (isWaitingSession(snapshot.status)) {
          deps.resolve?.({ keyPrefix: `session:${String(ref.harness)}:${String(ref.sessionId)}:` });
          deps.resolve?.({ keyPrefix: `waiting:${row.id}:` });
        }
      } catch {
        // A link we can't read is left as it is.
      }
    }
  };

  /**
   * The task left the machine picked for it (ADR 0039): the next start picks again. One that lost it before the go-ahead
   * can't have started anything on it, so the board's Sail doesn't wait for it to let go (`lettingGo`).
   */
  const pickEnded = (taskId: string, machineId: string): void => {
    const pick = repos.machinePicks.get(taskId);
    if (!pick || pick.machineId !== machineId) return;
    const dropped = pick.goAheadAt ? pick.dropped : [...new Set([...pick.dropped, machineId])];
    repos.machinePicks.put({ ...pick, machineId: null, dropped });
  };

  /** Whether the machine was picked for the task on Any machine and hasn't had its go-ahead (ADR 0039). */
  const mustAskGoAhead = (taskId: string, machineId: string): boolean => {
    const pick = repos.machinePicks.get(taskId);
    return pick?.machineId === machineId && pick.goAheadAt === null;
  };

  /** Ends a hold inside a write. Its waiting edits become the task's own state. False when there was none. */
  const endHold = (taskId: string, machine: MachineRecord, forced: boolean): boolean => {
    for (const edit of holds.editsForTask(taskId)) holds.deleteEdit(edit.id);
    if (!holds.delete(taskId)) return false;
    forgetMachineSessions(taskId, machine.instanceId);
    pickEnded(taskId, machine.id);
    deps.takeBackRequests?.(taskId, machine.id, { forced });
    return true;
  };

  /** Ends a hold inside a write, saying why in the task's Logbook. */
  const dropHold = (
    taskId: string,
    machine: MachineRecord,
    actor: string,
    why: Record<string, unknown>,
    fx: Effects,
  ): void => {
    if (!endHold(taskId, machine, why.forced === true || why.lost === true)) return;
    fx.log(taskId, actor, "released", { machine: machine.name, ...why });
  };

  /**
   * The machine no longer has the task and hasn't been told: what it says of it from here on is refused, and what was
   * going there on it is over as far as the board goes.
   */
  const loseHold = (task: TaskRecord, machine: MachineRecord, why: string): void => {
    holds.setLost({
      taskId: task.id,
      machineId: machine.id,
      lostAt: core.now().toISOString(),
      state: holds.base(task.id) ?? readTaskState(repos, task),
      reportId: null,
      branch: holds.get(task.id)?.branch ?? null,
      forked: false,
    });
    deps.endMachineRuns?.(machine.id, why, task.id);
  };

  /** Refuses what a machine says of a task it lost, and writes it in the Logbook so nothing of it is gone. */
  const refuseLate = (
    lost: LostHoldRecord,
    entry: Extract<ChangeLogEntry, { kind: "state" | "released" }>,
    machine: MachineRecord,
    fx: Effects,
  ): void => {
    const { state, events, usage } = entry.payload;
    // What it cost was spent all the same.
    if (usage) deps.keepUsage(machine.id, lost.taskId, usage);
    const changes = lateChanges(lost.state, state, events);
    if (changes.length > 0) fx.log(lost.taskId, BOARD_ACTOR, "late_update_refused", { machine: machine.name, changes });
    // Its copy is gone with the release: nothing more comes.
    if (entry.kind === "released") {
      holds.deleteLost(lost.taskId, machine.id);
      fx.task(lost.taskId);
    } else holds.setLost({ ...lost, state });
  };

  /** Removes an edit whose outcome the board now has, with the Logbook entries it wrote when it showed the edit early. */
  const finishEdit = (edit: HeldEditRecord): void => {
    holds.deleteEvents(edit.eventIds);
    holds.deleteEdit(edit.id);
  };

  /** Writes a machine's state of a task over the board's, with the Logbook entries the machine logged. */
  const applyState = (
    task: TaskRecord,
    payload: {
      state: TaskState;
      events: CopiedEvent[];
      usage?: CopiedUsage[] | undefined;
      begun?: string | null | undefined;
    },
    entryId: number,
    machine: MachineRecord,
    fx: Effects,
  ): void => {
    const statusChanged = payload.state.task.status !== task.status;
    const lane = repos.tasks.lane(task.projectId, payload.state.task.status).filter((t) => t.id !== task.id);
    // The lane is the board's: a task that changed column goes to the end of its new one.
    const base = statusChanged ? { ...task, position: positionAmong(lane, {}) } : task;
    const saved = writeTaskState(repos, base, payload.state, { actor: machine.name });
    holds.setBase(task.id, null);
    const edits = holds.editsForTask(task.id);
    const done = edits.filter((edit) => edit.settledHead !== null && edit.settledHead <= entryId);
    for (const edit of done) finishEdit(edit);
    const replanned = payload.events.some((event) => event.type === "plan_set");
    const sentPlan = edits.some((edit) => edit.op === "plans.setPlan");
    deps.approvals.replayed(task.id, {
      plan: replanned ? (sentPlan ? "echoed" : "written") : null,
      behind: edits.some((edit) => !done.includes(edit) && edit.op !== "approvals.changed"),
      begun: payload.begun,
    });
    if (payload.usage) deps.keepUsage(machine.id, task.id, payload.usage);
    for (const event of payload.events) fx.replay(task.id, event);
    fx.task(task.id);
    if (statusChanged && task.parentId) syncEpicStatus(repos, task.parentId, machine.name, fx);
    for (const id of new Set([task.resolvedByTaskId, saved.resolvedByTaskId])) {
      if (id && task.resolvedByTaskId !== saved.resolvedByTaskId) fx.detail(id);
    }
  };

  /** A task made on the machine: the board's row for it, held by that machine from the start. */
  const applyCreated = (
    entry: Extract<ChangeLogEntry, { kind: "created" }>,
    machine: MachineRecord,
    projectByRemote: ReadonlyMap<string, string>,
    fx: Effects,
  ): void => {
    const { identity, project: copied, state } = entry.payload;
    const byRemote = copied.remote ? projectByRemote.get(copied.remote) : undefined;
    // The board's own id for the project, else the same repository, else General: never a lane made unasked.
    const project =
      repos.projects.get(copied.id) ?? (byRemote ? repos.projects.get(byRemote) : null) ?? deps.projects.general();
    const at = core.now().toISOString();
    let { number } = identity;
    const prefix = identity.numberPrefix;
    const taken = repos.tasks.byNumberAny(number, prefix);
    // Never expected: the board gave out the plain numbers and each prefix has one counter. A clash keeps the task.
    if (taken) number = prefix ? repos.tasks.nextMachineNumber(prefix) : repos.tasks.nextNumber();
    if (prefix) {
      repos.tasks.raiseMachineCounter(prefix, number);
      if (!machine.prefixFixed) repos.fleet.update({ ...machine, prefixFixed: true });
    }
    const epic = entry.payload.epicId ? repos.tasks.get(entry.payload.epicId) : null;
    const parentId = epic?.kind === "epic" && epic.projectId === project.id && !epic.archivedAt ? epic.id : null;
    const task: TaskRecord = {
      ...blankTask(identity.id, number, prefix, project.id, at),
      kind: identity.kind,
      parentId,
      createdBy: identity.createdBy,
      createdAt: identity.createdAt,
      title: state.task.title,
      status: state.task.status,
      position: positionAmong(repos.tasks.lane(project.id, state.task.status), {}),
      ranOn: ranOnOf(machine),
      origin: repos.inCloud ? { ...machineRequester(machine), cameFrom: null } : null,
    };
    repos.tasks.insert(task);
    holds.insert({ taskId: task.id, machineId: machine.id, heldAt: at, afterLogId: 0 });
    applyState(task, entry.payload, entry.id, machine, fx);
    if (taken)
      fx.log(task.id, BOARD_ACTOR, "renumbered", { from: `${prefix}${identity.number}`, machine: machine.name });
    if (parentId) {
      fx.log(parentId, machine.name, "child_added", { task: taskNumberValue(task), title: task.title });
      syncEpicStatus(repos, parentId, machine.name, fx);
    }
  };

  const applyEntry = (
    entry: ChangeLogEntry,
    machine: MachineRecord,
    projectByRemote: ReadonlyMap<string, string>,
    fx: Effects,
  ): void => {
    // A machine's runs and notifications are history and news, not the task's state: whoever holds the task now,
    // and whether or not it is still held, they are the board's to keep.
    const lost = entry.taskId ? holds.lost(entry.taskId, machine.id) : null;
    if (entry.kind === "run") {
      const { run } = entry.payload;
      // The flag would ask for something about a task that is elsewhere now.
      return deps.keepRun?.(lost ? { ...run, needsAttention: false } : run, { id: machine.id, name: machine.name });
    }
    if (entry.kind === "repo_pr") return deps.keepRepoPr?.(entry.payload, machine.id);
    if (entry.kind === "notice") {
      if (lost) return;
      const { payload } = entry;
      if ("resolve" in payload) {
        if ("taskId" in payload.resolve && !repos.tasks.get(payload.resolve.taskId)) return;
        return deps.resolve?.(payload.resolve);
      }
      const { notice } = payload;
      const taskId = notice.taskId && repos.tasks.get(notice.taskId) ? notice.taskId : null;
      return deps.notify?.({ ...notice, taskId });
    }
    const task = repos.tasks.getAny(entry.taskId);
    const hold = holds.get(entry.taskId);
    // Entries from before this hold began (the task was taken back by force, then handed over again) are skipped
    // like those of a task the machine doesn't hold: what they say was given up.
    const held = hold?.machineId === machine.id && entry.id > hold.afterLogId;
    if (entry.kind === "created" && !task) return applyCreated(entry, machine, projectByRemote, fx);
    if (task && !held && lost && entry.kind !== "created") return refuseLate(lost, entry, machine, fx);
    // A task this board doesn't have the machine holding: its changes aren't the board's.
    if (!task || !held) return;
    applyState(task, entry.payload, entry.id, machine, fx);
    if (entry.kind !== "released") return;
    // A finished task the board took back by itself says so, with the worktrees the machine kept for work not pushed.
    const handBack = entry.payload.handBack;
    dropHold(task.id, machine, machine.name, handBack ? { handedBack: handBack.reason, kept: handBack.kept } : {}, fx);
  };

  /** Throws why the task can't go to the machine now, `from` being the one it is taken over from. */
  const refuseHandOver = (task: TaskRecord, machine: MachineRecord, opts: { forRun?: string; from?: string }): void => {
    const taskId = task.id;
    const machineId = machine.id;
    const label = taskLabel(task);
    if (task.kind === "epic") {
      throw new AppError("VALIDATION", `${label} is an epic; hand over its tasks, which are what an agent works on`);
    }
    if (task.manual) throw new AppError("VALIDATION", `${label} is a manual task, which no machine works on`);
    if (task.archivedAt !== null) throw new AppError("VALIDATION", `${label} is archived; unarchive it first`);
    notMerging(task);
    // The project waits for its held tasks to come back; handing it another would keep it waiting.
    const waiting = deps.projects.get(task.projectId).waiting;
    if (waiting) {
      const done = waiting.action === "delete" ? "deleted" : "archived";
      throw new AppError(
        "CONFLICT",
        `${label} isn't handed over: its project is ${done} once ${waiting.tasks.join(", ")} ` +
          `${waiting.tasks.length === 1 ? "is" : "are"} back from ${waiting.machines.join(", ") || "their machine"}. ` +
          "The user can cancel that in the project's settings, then hand it over",
      );
    }
    const hold = holds.get(taskId);
    if (hold && hold.machineId !== opts.from) {
      const holder = repos.fleet.get(hold.machineId)?.name ?? "a machine";
      throw new AppError("CONFLICT", `${label} is already held by ${holder}; take it back first`);
    }
    // On Cortex nothing waits for it there: going back to that machine, it no longer has anything to give up (place).
    if (deps.copies !== false && holds.lost(taskId, machineId)) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} had ${label} before and hasn't given it up yet; try again once it's connected and has`,
      );
    }
    // A reassigned task goes on as it was, with its machine told what the board knows: approved or not.
    if (!opts.from) deps.approvals.assertApproved(taskId);
    // On Cortex its own Sail is the only one, and sends its runs where the task is (ADR 0042).
    if (deps.copies === false) return;
    // A run going here would go on with the task held there, and its key no longer stops the machine's Sail
    // doing the same work: one engine per task. Start planned's own hand-over is the run that sends it.
    const going = repos.sailRuns
      .forTask(taskId, HANDOVER_RUNS)
      .find(
        (run) => !run.dryRun && !run.machine && run.id !== opts.forRun && SAIL_ACTIVE_STATUSES.includes(run.status),
      );
    if (going) {
      const title = deps.automationTitle?.(going.automation) ?? "A Sail run";
      const what = going.status === "queued" ? "is queued" : "is running";
      throw new AppError("CONFLICT", `${title} ${what} for ${label}; hand it over once that finishes`);
    }
  };

  return {
    get: (taskId) => holds.get(taskId),
    forMachine: (machineId) => holds.forMachine(machineId),

    prepare(taskId, machineId, remote, opts = {}) {
      const task = taskOf(taskId);
      const machine = machineOf(machineId);
      refuseHandOver(task, machine, opts);
      const project = deps.projects.get(task.projectId);
      const state = readTaskState(repos, task);
      const approval = deps.approvals.toMachine(taskId);
      return {
        identity: identityOf(task),
        project: {
          id: project.id,
          title: project.title,
          remote: remote?.remote ?? null,
          remoteUrl: remote?.remoteUrl ?? null,
          ...folderFor(project, machineId),
        },
        epicId: task.parentId,
        state,
        events: repos.logbook.recent(taskId, HANDOVER_EVENTS).map(copiedEvent),
        references: repos.tasks.getMany(referencedIds(task, state)).map(referenceOf),
        runs: repos.sailRuns
          .forTask(taskId, HANDOVER_RUNS)
          .filter((run) => !run.dryRun && run.finishedAt !== null)
          .map(({ machine: _machine, sentTo: _sentTo, ...run }) => run),
        // This board sets each project's folder on its machines (ADR 0019), and names the machine in what it says.
        checkouts: true,
        // Picked for a task on Any machine: it asks before it first starts it (ADR 0039).
        ...(mustAskGoAhead(taskId, machineId) ? { goAhead: true } : {}),
        machineName: machine.name,
        ...(approval !== undefined ? { approval } : {}),
        ...(opts.fork ? { fork: opts.fork } : {}),
      };
    },

    confirm(taskId, machineId, sent, head, actor, opts = {}) {
      core.write((fx) => {
        const task = taskOf(taskId);
        const machine = machineOf(machineId);
        // Again here: a merge may have started while the machine took the task.
        notMerging(task);
        const before = holds.get(taskId);
        if (opts.from ? before?.machineId !== opts.from : before) {
          throw new AppError(
            "CONFLICT",
            before
              ? `${taskLabel(task)} is already held`
              : `${taskLabel(task)} came back meanwhile; hand it over again`,
          );
        }
        // The whole state, not only when the task was last touched: a link or a label added meanwhile doesn't
        // stamp the task, and the machine's first entry would take it away again.
        if (JSON.stringify(readTaskState(repos, task)) !== JSON.stringify(sent)) {
          throw new AppError("CONFLICT", `${taskLabel(task)} changed while it was being handed over; try again`);
        }
        const from = opts.from ? machineOf(opts.from) : null;
        if (from) {
          loseHold(task, from, `${taskLabel(task)} was reassigned from ${from.name} to ${machine.name}`);
          endHold(taskId, from, true);
        }
        if (opts.forked) holds.setForked(taskId);
        holds.insert({ taskId, machineId, heldAt: core.now().toISOString(), afterLogId: head });
        // Holding it again (pinned or reassigned there, not picked), it is no longer one that lost it before the
        // go-ahead: a later loss there is waited for as any is (ADR 0039).
        const pick = repos.machinePicks.get(taskId);
        if (pick?.dropped.includes(machineId)) {
          repos.machinePicks.put({ ...pick, dropped: pick.dropped.filter((id) => id !== machineId) });
        }
        // Kept once the task is back, so the card still says where it ran. A task that was reassigned also runs there
        // from now on, whatever was chosen before.
        repos.tasks.update({ ...task, ranOn: ranOnOf(machine), ...(from ? { runOn: machine.id } : {}) });
        if (from) fx.log(taskId, actor, "reassigned", { from: from.name, to: machine.name });
        else fx.log(taskId, actor, "handed_over", { machine: machine.name });
      });
      return deps.detail(taskId);
    },

    place(taskId, machineId, actor, opts = {}) {
      core.write((fx) => {
        const task = taskOf(taskId);
        const machine = machineOf(machineId);
        refuseHandOver(task, machine, opts);
        // Back on a machine still to be told it lost the task: it goes on with it there instead.
        holds.deleteLost(taskId, machineId);
        const from = opts.from ? machineOf(opts.from) : null;
        if (from) {
          // Told to stop and push now when it is connected, else once it is (sync.ts, giveUpThere).
          loseHold(task, from, `${taskLabel(task)} was moved from ${from.name} to ${machine.name}`);
          endHold(taskId, from, false);
        }
        holds.insert({
          taskId,
          machineId,
          heldAt: core.now().toISOString(),
          afterLogId: holds.sync(machineId).appliedLogId,
        });
        const pick = repos.machinePicks.get(taskId);
        if (pick?.dropped.includes(machineId)) {
          repos.machinePicks.put({
            ...pick,
            dropped: pick.dropped.filter((id) => id !== machineId),
          });
        }
        repos.tasks.update({
          ...task,
          ranOn: ranOnOf(machine),
          ...(from ? { runOn: machine.id } : {}),
        });
        if (from)
          fx.log(taskId, actor, "reassigned", {
            from: from.name,
            to: machine.name,
          });
        else fx.log(taskId, actor, "handed_over", { machine: machine.name });
      });
      return deps.detail(taskId);
    },

    unplace(taskId, actor, why = {}) {
      core.write((fx) => {
        const hold = holds.get(taskId);
        if (!hold) return;
        const machine = machineOf(hold.machineId);
        // A finished task's hand-back has cleaned up there already; a take-back still has the machine stop and push.
        if (!why.handedBack)
          loseHold(taskOf(taskId), machine, `${taskLabel(taskOf(taskId))} was taken back from ${machine.name}`);
        dropHold(taskId, machine, actor, why, fx);
      });
    },

    toGiveUp: (machineId) => holds.lostBy(machineId),

    forceRelease(taskId, actor) {
      core.write((fx) => {
        const task = taskOf(taskId);
        const hold = holds.get(taskId);
        if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
        const machine = machineOf(hold.machineId);
        loseHold(task, machine, `${taskLabel(task)} was taken back from ${machine.name} without waiting for it`);
        dropHold(taskId, machine, actor, { forced: true }, fx);
      });
    },

    comeBackReplaced(machineId, actor) {
      core.write((fx) => {
        const machine = machineOf(machineId);
        const replacedAt = core.now().toISOString();
        for (const { taskId, branch } of holds.forMachine(machineId)) {
          const task = repos.tasks.getAny(taskId);
          const started = task?.archivedAt === null && (task.status === "in_progress" || task.status === "review");
          // On Cortex the task still runs there: the new install has its id, and nothing kept there to lose but the
          // worktree, whose unpushed work the flag below names. The old install can push nowhere, so no fork either.
          const stays = deps.copies === false;
          if (started) {
            deps.endMachineRuns?.(machineId, `${machine.name} was replaced by a new install`, taskId);
            if (!stays)
              holds.setReplaced({
                taskId,
                machineId,
                replacedAt,
                branch,
                handOver: true,
              });
          } else if (branch && !stays) {
            // Put back or finished after work on it was pushed: it stays here, but the old install may push there still.
            holds.setReplaced({ taskId, machineId, replacedAt, branch, handOver: false });
          }
          if (!stays) endHold(taskId, machine, true);
          if (!task) continue;
          // Losing contact turned it off; on again since, it would start on an install that has nothing set up yet.
          const sailOff = task.status !== "done" && task.sail === true;
          const runsOn = task.runOn ?? repos.projects.get(task.projectId)?.runOn;
          repos.tasks.update({
            ...task,
            ...(runsOn === machineId || task.status === "done" ? {} : { runOn: machineId }),
            ...(started ? { attentionRequest: lostWork(machine.name, branch, task.attentionRequest, replacedAt) } : {}),
            ...(sailOff ? { sail: false } : {}),
          });
          fx.log(taskId, actor, "machine_replaced", { machine: machine.name, started, branch, sailOff });
          fx.task(taskId);
        }
        // What it had lost before and not let go of: it never will, and may still push there all the same.
        for (const lost of holds.unforkedBy(machineId)) {
          holds.setReplaced({ taskId: lost.taskId, machineId, replacedAt, branch: lost.branch, handOver: false });
        }
        for (const taskId of holds.lostBy(machineId)) {
          holds.deleteLost(taskId, machineId);
          fx.task(taskId);
        }
      });
    },
    replaced: (taskId) => holds.replaced(taskId),
    replacedOn: (machineId) => holds.replacedOn(machineId).filter((hold) => hold.handOver),

    lost: (taskId, machineId) => holds.lost(taskId, machineId),
    lettingGo: (taskId) => {
      // On Cortex there is no copy to let go of: the task went on at once (stillToTell).
      if (deps.copies === false) return [];
      // A machine that lost a task on Any machine before its go-ahead started nothing on it (ADR 0039).
      const dropped = repos.machinePicks.get(taskId)?.dropped ?? [];
      return holds.lostOf(taskId).flatMap((lost) => {
        const machine = dropped.includes(lost.machineId) ? undefined : repos.fleet.get(lost.machineId);
        return machine ? [{ machineId: machine.id, machineName: machine.name, lostAt: lost.lostAt }] : [];
      });
    },
    unforked: (taskId) => holds.unforked(taskId),
    stillToTell: (taskId) => (deps.copies === false ? holds.lostOf(taskId).map((lost) => lost.machineId) : []),

    gaveUp(taskId, machineId, report) {
      core.write((fx) => {
        const lost = holds.lost(taskId, machineId);
        const stays = !lost && holds.get(taskId)?.machineId === machineId;
        // On Cortex the task left at once, and this is the one report of its move (ADR 0042).
        const moved = deps.copies === false && !stays;
        if (!stays && !moved && (!lost || lost.reportId === report.id)) return;
        // On Cortex its report is all a loss waits for: there is no copy to release after it.
        if (lost && deps.copies === false) holds.deleteLost(taskId, machineId);
        else if (lost) holds.setLost({ ...lost, reportId: report.id });
        const { stopped, left, pushed, kept } = report;
        if (stopped.length + left.length + pushed.length + kept.length === 0) return;
        fx.log(taskId, BOARD_ACTOR, "machine_gave_up", {
          machine: machineOf(machineId).name,
          stopped,
          left,
          pushed,
          kept,
          ...(stays ? { stays } : {}),
        });
      });
    },

    seenOnBranch(taskId, machineId, branch) {
      const hold = holds.get(taskId);
      if (hold?.machineId === machineId && hold.branch !== branch) core.write(() => holds.setBranch(taskId, branch));
    },

    position(machineId) {
      const machine = machineOf(machineId);
      const sync = holds.sync(machineId);
      return {
        epoch: sync.epoch,
        appliedLogId: sync.appliedLogId,
        prefix: machine.prefix,
        counter: repos.tasks.machineCounter(machine.prefix),
      };
    },

    apply(machineId, response, projectByRemote = new Map()) {
      const from = machineRequester(machineOf(machineId));
      const work = (fx: Effects): ApplyResult => {
        const machine = machineOf(machineId);
        const sync = holds.sync(machineId);
        let cursor = sync.appliedLogId;
        if (sync.epoch !== null && sync.epoch !== response.epoch) {
          // Another log: the machine's database was replaced, and its ids start again. The copies it had are gone.
          cursor = 0;
          holds.resetLogPositions(machineId);
          // On Cortex a hold has no copy behind it to lose.
          for (const hold of deps.copies === false ? [] : holds.forMachine(machineId)) {
            if (!response.held.includes(hold.taskId)) dropHold(hold.taskId, machine, BOARD_ACTOR, { lost: true }, fx);
          }
          // The runs it had going are gone with its database: nothing will end them but this.
          deps.endMachineRuns?.(machineId, `${machine.name}'s database was replaced before this run finished`);
        }
        let applied = 0;
        let error: string | null = null;
        for (const stored of response.entries) {
          // Applied before: a connection that dropped after the answer left sends the same entries again.
          if (stored.id <= cursor) continue;
          let entry: ChangeLogEntry;
          try {
            entry = readChangeLogEntry(stored);
          } catch (cause) {
            if (!(cause instanceof ChangeLogFormatError)) throw cause;
            error = cause.message;
            break;
          }
          applyEntry(entry, machine, projectByRemote, fx);
          cursor = stored.id;
          applied += 1;
        }
        holds.setSync({ machineId, epoch: response.epoch, appliedLogId: cursor });
        // Only once the whole log is read: a task made on the machine has no hold here until its `created` entry is
        // applied, and that entry may be past what this answer carried or past one that couldn't be read.
        const caughtUp = error === null && cursor >= response.head;
        // A copy it dropped without saying so (its database was replaced): nothing more comes of it.
        if (caughtUp) {
          for (const id of holds.lostBy(machineId)) {
            if (response.held.includes(id)) continue;
            holds.deleteLost(id, machineId);
            fx.task(id);
          }
        }
        const stray = caughtUp ? response.held.filter((id) => holds.get(id)?.machineId !== machineId) : [];
        return { applied, appliedLogId: cursor, stray, error, more: error === null && cursor < response.head };
      };
      return asRequester(from, () => core.write(work));
    },

    pendingEdits: (machineId) => holds.editsForMachine(machineId).filter((e) => e.settledHead === null),

    referencesFor(machineId) {
      const held = holds.forMachine(machineId).map((h) => h.taskId);
      const heldSet = new Set(held);
      const ids = new Set<string>();
      const tasks = repos.tasks.getMany(held).toSorted((a, b) => a.id.localeCompare(b.id));
      for (const task of tasks) {
        for (const id of referencedIds(task, readTaskState(repos, task))) if (!heldSet.has(id)) ids.add(id);
      }
      const references = repos.tasks
        .getMany([...ids])
        .map(referenceOf)
        .toSorted((a, b) => a.id.localeCompare(b.id));
      // An epic in the trash is none, as the board shows it.
      const known = new Set(references.map((r) => r.id));
      return {
        references,
        epics: Object.fromEntries(
          tasks.map((t) => [t.id, t.parentId !== null && known.has(t.parentId) ? t.parentId : null]),
        ),
      };
    },

    settleEdit(editId, result) {
      const work = (fx: Effects): void => {
        const edit = holds.edit(editId);
        if (!edit) return;
        if (!result.applied) {
          // What the board showed early is taken back; the machine's next entry puts the task as it is there.
          finishEdit(edit);
          // A retry is the run's key, which no entry carries back: the run is put as it was.
          if (edit.op === "sail.retry") unretire(String(edit.args[0]));
          // A session the machine wouldn't start: the board's copy of the request goes, so it doesn't hold the
          // one-per-hour rule here for a session that never came.
          if (edit.op === "taskSessions.request" && edit.ids[0]) repos.taskSessionRequests.delete(edit.ids[0]);
          fx.log(edit.taskId, BOARD_ACTOR, "edit_refused", { edit: edit.op, reason: result.error ?? "" });
          return;
        }
        // The entry with the outcome may have been applied already, on the poll that was waiting meanwhile.
        if (result.head <= holds.sync(edit.machineId).appliedLogId) finishEdit(edit);
        else holds.settleEdit(editId, result.head);
        fx.task(edit.taskId);
      };
      const machine = repos.fleet.get(holds.edit(editId)?.machineId ?? "");
      // The machine's answer, though the owner's own request may be what sent the edit.
      if (machine) asRequester(machineRequester(machine), () => core.write(work));
    },

    allocateNumber: () => core.write(() => repos.tasks.nextNumber()),

    assertNotHeld(taskIds, what) {
      // Cortex orders every task itself: a machine it runs on has no copy to keep in step (ADR 0042).
      if (deps.copies === false) return;
      const held = holds.forTasks(taskIds);
      const first = [...held.values()][0];
      if (!first) return;
      const task = repos.tasks.getAny(first.taskId);
      const machine = repos.fleet.get(first.machineId)?.name ?? "a machine";
      throw new AppError(
        "CONFLICT",
        `${task ? taskLabel(task) : "A task"} is held by ${machine}, so it can't be ${what}; take it back first`,
      );
    },
  };
}
