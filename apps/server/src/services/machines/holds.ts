import { performance } from "node:perf_hooks";
import {
  ChangeLogFormatError,
  isRunningSession,
  isThreadAtWork,
  isWaitingSession,
  readChangeLogEntry,
  taskLabel,
  type AttentionRequest,
  type ChangeLogEntry,
  type ChangesResponse,
  type GaveUp,
  type AgentSessionSnapshot,
  type T3ThreadSnapshot,
  type RepoPrReviewed,
  type SailRun,
  type NotifyInput,
  type RunMachine,
  type TaskDetail,
  type Requester,
  type StartGrantReply,
  START_GRANT_MS,
  START_GRANT_SLACK_MS,
} from "@repo/contracts";
import type { HoldRecord, LossRecord, StartGrantRecord } from "../../db/repos/holds.ts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import type { RanOnRecord, TaskRecord } from "../../db/repos/tasks.ts";
import { parseJson } from "../../db/database.ts";
import type { LinkRow } from "../../db/repos/links.ts";
import { AppError, notFound } from "../../errors.ts";
import type { Core, Effects } from "../core.ts";
import type { ApprovalsService } from "../approvals.ts";
import { asRequester } from "../requester.ts";
import type { ResolveMatch } from "../notifications.ts";

// Cortex's side of tasks on its machines (docs/features/fleet.md#held-tasks): which machine each task runs on, and
// how far each machine's change log has been applied. A machine keeps no copy of a task: a hold says only where it
// runs, and the work comes with the task (ADR 0042).

/** Who writes what a machine reported in the Logbook: Cortex, on the machine's word. */
const BOARD_ACTOR = "board";
/** The kinds of entry a machine wrote of the copies it kept before; one still in its log is passed over. */
const RETIRED_KINDS: ReadonlySet<string> = new Set(["state", "created", "released"]);

/** What a machine tells Cortex is its own doing, or an agent's there: never the owner's. */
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
const lostWork = (machine: string, standing: AttentionRequest | null, requestedAt: string): AttentionRequest => ({
  actor: BOARD_ACTOR,
  requestedAt,
  message:
    `${machine} was replaced by a new install, so work on this that was never pushed is gone. It goes on there from ` +
    "what was last pushed, if anything was, once its project is set up there. Sail is off for it and nothing starts by " +
    "itself: look at what is there, then start it again." +
    (standing ? `\n\n${standing.actor} had asked: ${standing.message}` : ""),
});

/** Where Cortex is in a machine's log. */
export interface MachinePosition {
  epoch: string | null;
  appliedLogId: number;
}

export interface ApplyResult {
  /** Entries applied by this call. */
  applied: number;
  appliedLogId: number;
  /** Set when an entry couldn't be read; everything before it was applied and the position stays there. */
  error: string | null;
  /** The machine has entries this answer didn't carry: read again. */
  more: boolean;
}

export interface HoldsService {
  get(taskId: string): HoldRecord | null;
  /** Changes each time the task's hold is placed or ended: a start sent under one checks it (remoteWork.ts). */
  generation(taskId: string): number;
  /**
   * The task's fence count (fleet.md#the-dispatch-fence): every hold placed or ended and every stop moves it on, and it
   * outlives restarts and restores. What is sent to a machine for the task carries it.
   */
  fence(taskId: string): number;
  /** The fence count at the task's last stop: what was sent before it goes nowhere, held or not. */
  stoppedFence(taskId: string): number;
  /** The task is being stopped: moves its count on and marks it as the stop's, which the stop carries. */
  stopped(taskId: string): number;
  /** On a machine: Cortex took the task from it or stopped it at `fence`. Kept in its database, only ever raised. */
  revoke(taskId: string, fence: number): void;
  /** On a machine: whether what was sent for the task at `fence` was overtaken by a loss or a stop since. */
  revoked(taskId: string, fence: number): boolean;
  /** On a machine: every task's count it refuses below, which Cortex catches up with (`catchUp`). */
  floors(): Array<{ taskId: string; below: number }>;
  /**
   * On Cortex: raises the task's counts to at least what a machine refuses below, so a board whose counts went back (a
   * new file) never sends a count the machine already refuses. Answers the count it raised them to, or null when they
   * were that high already. Only the task being sent there is raised: a machine moves no other task's count. With
   * `from`, the count a start set out with, it answers null too when the task's count had already moved on from it (a
   * stop or a placement meanwhile): the raise still happens, but that start may not take it as its own.
   */
  catchUp(taskId: string, below: number, from?: number | null): number | null;
  forMachine(machineId: string): HoldRecord[];
  /**
   * The machine's install is gone, by being removed or replaced: nothing reads its sessions and threads again, so what
   * those of epics, of Planned tasks and of the tasks still held there last said no longer holds. A planning chat that
   * worked may well go on, so its task waits until the user says it is done.
   */
  forgetInstall(machine: Pick<MachineRecord, "id" | "instanceId">): void;
  /**
   * Hands a task to a machine (ADR 0042): records that the task runs there from now on, with nothing sent. With `from`,
   * it moves there from that machine at once; the caller has that one stop and push. Throws VALIDATION for a task that
   * can't be handed over (an epic, a manual or archived task) and CONFLICT for one held by another machine than `from`.
   */
  place(taskId: string, machineId: string, actor: string, opts?: { forRun?: string; from?: string }): TaskDetail;
  /** Runs `fn` as one write, so nothing sees a task started without the machine placed on it in the same call. */
  inOneWrite<T>(fn: () => T): T;
  /**
   * Takes a task back from its machine: nothing comes back from it, as it kept no copy. `why` goes in the Logbook.
   * Nothing for a task no machine holds.
   */
  unplace(
    taskId: string,
    actor: string,
    why?: Record<string, unknown>,
    /**
     * The hold's `generation` when the caller decided: a hold placed or ended since (a reply that came late) is left as
     * it is, and false is answered.
     */
    expected?: number,
  ): boolean;
  /**
   * The tasks the machine no longer has and hasn't been told to stop and push yet (`lost` until its report comes): a
   * take-back or a move while it was away, or that it didn't answer (ADR 0042).
   */
  toGiveUp(machineId: string): string[];
  /**
   * What the machine is still to be told of the task (`toGiveUp`): its loss, or the task gone with a whole-board
   * restore (gone_holds, told by its id as there is no task left to carry), with the loss's fence count and the links
   * to stop there beside the task's own. Null when nothing.
   */
  loss(taskId: string, machineId: string): LossRecord | null;
  /**
   * The machine's install is being replaced: what it held stays there, as the new install has its id. A started task has
   * Sail turned off and is flagged for what the old install never pushed.
   */
  comeBackReplaced(machineId: string, actor: string): void;
  /**
   * The machines a task was moved or taken from that still have to be told to stop and push it (`toGiveUp`): the task
   * went on at once, so only a new pick on Any machine keeps off them.
   */
  stillToTell(taskId: string): string[];
  /**
   * Writes down what the machine did when it was told it lost the task, or as it stopped for a move: the report is all
   * a loss waits for. Nothing to say, nothing written.
   */
  gaveUp(taskId: string, machineId: string, report: GaveUp, seq?: number | null): void;
  /**
   * A machine asks to start job work of the task it was sent at count `fence` (ADR 0048): granted only while that is the
   * task's count now (nothing placed, taken back or stopped since), the task isn't held by another machine, and no other
   * machine it was moved from may still start it, which is refused until then (`retryAt`). Each grant is
   * written down, and holds on the machine for `START_GRANT_MS` from its ask.
   */
  grantStart(taskId: string, machineId: string, fence: number): StartGrantReply;
  /**
   * The machine the task moved from that may still start it, while it may (`grantStart`'s wait), for a start on
   * `machineId` that asks no grant: one the user starts in that machine's T3 Code or terminal. Null once it can't.
   */
  movingTo(taskId: string, machineId: string): { fromName: string; until: string } | null;
  /**
   * The machine has kept the task's count at `below` (its give-up or a stop answered): its grants below are over, and
   * so are the stops it was owed up to it.
   */
  acknowledged(taskId: string, machineId: string, below: number): void;
  /** A stop of the task at `below` is on its way to the machine: owed to it until it keeps it (`acknowledged`, `kept`). */
  stopOwed(taskId: string, machineId: string, below: number): void;
  /** The stops the machine is owed, each by its count: told it as it connects (`fleetSync.owed`). */
  owedStops(machineId: string): { taskId: string; below: number }[];
  /** The machine took the counts it was told as it connected: the stops at or under each are told. */
  kept(machineId: string, fences: readonly { taskId: string; below: number }[]): void;
  /** When the machine's grant of the task was given (null: none), read before asking it to clean the task up. */
  grantedAt(taskId: string, machineId: string): string | null;
  /**
   * The machine cleaned up a task it handed back, which it refuses while any job of the task is there: its grant given
   * at `grantedAt`, read before it was asked, was for a job that is over. One given since is left to run out.
   */
  cleanedUp(taskId: string, machineId: string, grantedAt: string | null): void;
  position(machineId: string): MachinePosition;
  /** Applies a machine's log entries in order, each once, in one write. */
  apply(machineId: string, response: Pick<ChangesResponse, "epoch" | "head" | "entries">): ApplyResult;
}

/**
 * When each start grant this process gave was given on the monotonic clock, by task, machine and when on the wall
 * clock. A grant holds until it has run out on both clocks, so the wall clock jumping forward doesn't end one early
 * while the machine's own clocks still count it young. Kept for the whole server, not one board: a grant that went to
 * another board (projectMoves) keeps its reading there. One from before a restart has only the wall
 * clock to go by.
 */
const issuedGrants = new Map<string, number>();
const issuedKey = (grant: Pick<StartGrantRecord, "taskId" | "machineId" | "grantedAt">) =>
  `${grant.taskId}\n${grant.machineId}\n${grant.grantedAt}`;

export function createHoldsService(
  core: Core,
  deps: {
    /** Who is merging the task's pull request now (mergeClaims), or null: a task mid-merge isn't handed over. */
    merging?: (taskId: string) => string | null;
    approvals: Pick<ApprovalsService, "assertApproved">;
    detail: (id: string) => TaskDetail;
    /** Keeps a run the machine's own Sail made, inside the write that applies its entry. */
    keepRun?: (run: SailRun, machine: RunMachine) => void;
    /** Keeps what the machine's Sail did on another person's PR, inside the write that applies its entry. */
    keepRepoPr?: (reviewed: RepoPrReviewed, machineId: string) => void;
    /** Raises a notification the machine raised, by Cortex's switches. */
    notify?: (input: NotifyInput) => void;
    /** Marks read what the machine marked read. */
    resolve?: (match: ResolveMatch) => void;
    /** Ends a machine's runs Cortex has going, when nothing on the machine will end them any more. */
    endMachineRuns?: (machineId: string, error: string, taskId?: string) => void;
    /** The monotonic clock in milliseconds, which start grants are also timed on; tests swap it. */
    mono?: () => number;
  },
): HoldsService {
  const { repos } = core;
  const holds = repos.holds;
  // A count past the last one a board counts to exactly, from a build before the limits, would stop Stop and placement
  // counting on: brought back as the board opens. Any count below that, the board's own included, is kept.
  holds.capFences();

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

  /**
   * The machine's sessions on the task are read there and reach Cortex only while it holds the task, or for an epic or a
   * Planned task, while the machine is there at all. One that still says it works would say so for good, so a session
   * becomes unknown, as Cortex can't tell, and a thread idle. That idle is heard from nobody (no `synced_at`), so it
   * isn't the end of its turn (`liveAgentLinks`) until the machine is asked about it again, as it is while the task is
   * Planned: one that is away, or removed, may run on. The last word of a quiet one stands.
   */
  const forgetMachineSessions = (taskId: string, instanceId: string): void => {
    const planned = repos.tasks.get(taskId)?.status === "planned";
    const rows = repos.links.forTasks([taskId]);
    /** Whether a thread there of its CLI was read quiet as late as the session: once its time is gone nobody can tell. */
    const spokenFor = (session: LinkRow): boolean =>
      rows.some((row) => {
        if (row.kind !== "t3_thread" || !row.synced_at || !session.synced_at) return false;
        const machineId = parseJson<{ machine?: { id?: unknown } }>(row.ref_json)?.machine?.id;
        const thread = parseJson<T3ThreadSnapshot>(row.snapshot_json);
        return (
          machineId === instanceId &&
          thread !== null &&
          thread.harness === parseJson<{ harness?: unknown }>(session.ref_json)?.harness &&
          !isThreadAtWork(thread.status) &&
          Date.parse(row.synced_at) >= Date.parse(session.synced_at)
        );
      });
    for (const row of rows) {
      if ((row.kind !== "agent_session" && row.kind !== "t3_thread") || !row.ref_json || !row.snapshot_json) continue;
      try {
        const ref = JSON.parse(row.ref_json) as { machine?: { id?: unknown }; harness?: unknown; sessionId?: unknown };
        if (row.kind === "t3_thread") {
          // A thread in the machine's T3 Code, read there too.
          if (ref.machine?.id !== instanceId) continue;
          const thread = JSON.parse(row.snapshot_json) as T3ThreadSnapshot;
          if (!isThreadAtWork(thread.status)) continue;
          repos.links.setSnapshot(row.id, JSON.stringify({ ...thread, status: "idle" }), null);
          deps.resolve?.({ keyPrefix: `waiting:${row.id}:` });
          continue;
        }
        const snapshot = JSON.parse(row.snapshot_json) as AgentSessionSnapshot;
        if (ref.machine?.id !== instanceId || !isRunningSession(snapshot.status)) continue;
        // Of a planning chat that may be over, where unknown would hold the task again: one at its prompt keeps its
        // word, and one in an app goes on going by its thread (`liveAgentLinks`), as an idle nobody heard. Not by a
        // thread last read before it was: that says nothing of what the session went on to do.
        if (planned && snapshot.status === "idle") continue;
        if (planned && snapshot.status === "running" && snapshot.inApp && spokenFor(row)) {
          repos.links.setSnapshot(row.id, JSON.stringify({ ...snapshot, status: "idle" }), null);
          continue;
        }
        const { lastActivityAt: _waitedSince, ...rest } = snapshot;
        repos.links.setSnapshot(row.id, JSON.stringify({ ...rest, status: "unknown" }), core.stamp());
        // Nor can Cortex tell it still waits: what it said of the wait is over (links.ts notifyOnChange).
        if (isWaitingSession(snapshot.status)) {
          deps.resolve?.({ keyPrefix: `session:${String(ref.harness)}:${String(ref.sessionId)}:` });
          deps.resolve?.({ keyPrefix: `waiting:${row.id}:` });
        }
      } catch {
        // A link we can't read is left as it is.
      }
    }
  };

  /** The task left the machine picked for it (ADR 0039): the next start picks again. */
  const pickEnded = (taskId: string, machineId: string): void => {
    const pick = repos.machinePicks.get(taskId);
    if (!pick || pick.machineId !== machineId) return;
    repos.machinePicks.put({ ...pick, machineId: null });
  };

  /** Ends a hold inside a write. False when there was none. */
  const endHold = (taskId: string, machine: MachineRecord): boolean => {
    if (!holds.delete(taskId)) return false;
    forgetMachineSessions(taskId, machine.instanceId);
    pickEnded(taskId, machine.id);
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
    if (!endHold(taskId, machine)) return;
    fx.log(taskId, actor, "released", { machine: machine.name, ...why });
  };

  /**
   * The machine no longer has the task and hasn't been told: it is told to stop and push (`toGiveUp`), what it says of
   * the task meanwhile is news only, and what was going there on it is over as far as Cortex goes.
   */
  const loseHold = (task: TaskRecord, machine: MachineRecord, why: string): void => {
    holds.setLost({ taskId: task.id, machineId: machine.id, lostAt: core.now().toISOString() });
    deps.endMachineRuns?.(machine.id, why, task.id);
  };

  const applyEntry = (entry: ChangeLogEntry, machine: MachineRecord): void => {
    // A machine's runs and notifications are history and news, not the task's state: whoever holds the task now,
    // and whether or not it is still held, they are Cortex's to keep.
    const lost = entry.taskId ? holds.lost(entry.taskId, machine.id) : null;
    if (entry.kind === "run") {
      const { run } = entry.payload;
      // The flag would ask for something about a task that is elsewhere now.
      return deps.keepRun?.(lost ? { ...run, needsAttention: false } : run, { id: machine.id, name: machine.name });
    }
    if (entry.kind === "repo_pr") return deps.keepRepoPr?.(entry.payload, machine.id);
    if (lost) return;
    const { payload } = entry;
    if ("resolve" in payload) {
      if ("taskId" in payload.resolve && !repos.tasks.get(payload.resolve.taskId)) return;
      return deps.resolve?.(payload.resolve);
    }
    const { notice } = payload;
    const taskId = notice.taskId && repos.tasks.get(notice.taskId) ? notice.taskId : null;
    return deps.notify?.({ ...notice, taskId });
  };

  /** Throws why the task can't go to the machine now, `from` being the one it is taken over from. */
  const refuseHandOver = (task: TaskRecord, opts: { from?: string }): void => {
    const label = taskLabel(task);
    if (task.kind === "epic") {
      throw new AppError("VALIDATION", `${label} is an epic; hand over its tasks, which are what an agent works on`);
    }
    if (task.manual) throw new AppError("VALIDATION", `${label} is a manual task, which no machine works on`);
    if (task.archivedAt !== null) throw new AppError("VALIDATION", `${label} is archived; unarchive it first`);
    notMerging(task);
    const hold = holds.get(task.id);
    if (hold && hold.machineId !== opts.from) {
      const holder = repos.fleet.get(hold.machineId)?.name ?? "a machine";
      throw new AppError("CONFLICT", `${label} is already held by ${holder}; take it back first`);
    }
    // A reassigned task goes on as it was, with its machine told what Cortex knows: approved or not.
    if (!opts.from) deps.approvals.assertApproved(task.id);
  };

  /** How long after Cortex answered a grant it may still hold on the machine. */
  const GRANT_LASTS_MS = START_GRANT_MS + START_GRANT_SLACK_MS;
  const mono = deps.mono ?? (() => performance.now());
  /** How much longer a grant may hold on its machine, by the later of the two clocks; 0 or less once it has run out. */
  const leftOf = (grant: StartGrantRecord, now: number): number => {
    const wall = Date.parse(grant.grantedAt) + GRANT_LASTS_MS - now;
    const at = issuedGrants.get(issuedKey(grant));
    const steady = at === undefined ? -Infinity : at + GRANT_LASTS_MS - mono();
    return Math.max(wall, steady);
  };
  const movingFrom = (taskId: string, to: string | null) => {
    const now = core.now().getTime();
    const seq = holds.fence(taskId);
    let last: { grant: StartGrantRecord; left: number } | null = null;
    for (const grant of holds.grantsOf(taskId, "")) {
      if (grant.machineId === to) continue;
      // A grant from before the task's count moved on; one at the count now is work sent under this placement, unless
      // its machine was removed since: its runs were ended as it went, so nothing here says what it may still start.
      if (grant.fence >= seq && repos.fleet.get(grant.machineId)) continue;
      const left = leftOf(grant, now);
      if (left > 0 && (!last || left > last.left)) last = { grant, left };
    }
    if (!last) return null;
    const until = new Date(now + last.left).toISOString();
    return { from: last.grant.machineId, fromName: last.grant.machineName, until };
  };
  /** Drops the grants that have run out on both clocks. */
  const pruneGrants = (now: number) => {
    for (const grant of holds.grantsBefore(new Date(now - GRANT_LASTS_MS).toISOString())) {
      if (leftOf(grant, now) <= 0) {
        holds.dropGrantGivenAt(grant.taskId, grant.machineId, grant.grantedAt, { carried: true });
      }
    }
    const at = mono();
    for (const [key, given] of issuedGrants) if (given + GRANT_LASTS_MS <= at) issuedGrants.delete(key);
  };

  return {
    grantStart: (taskId, machineId, fence) =>
      core.write((): StartGrantReply => {
        const refuse = (refusal: string, retryAt: string | null = null): StartGrantReply => ({
          granted: false,
          refusal,
          retryAt,
        });
        const task = repos.tasks.get(taskId);
        if (!task) return refuse("its task is no longer on the board");
        const machine = repos.fleet.get(machineId);
        if (!machine) return refuse("this machine was removed from the board");
        const label = taskLabel(task);
        if (fence !== holds.fence(taskId)) {
          return refuse(`${label} was taken from ${machine.name}, moved or stopped after this was sent`);
        }
        const hold = holds.get(taskId);
        if (hold && hold.machineId !== machineId) {
          return refuse(`${label} is held by ${repos.fleet.get(hold.machineId)?.name ?? "another machine"}`);
        }
        const moving = movingFrom(taskId, machineId);
        if (moving) {
          return refuse(`${label} is moving to ${machine.name} once ${moving.fromName} has let it go`, moving.until);
        }
        const now = core.now();
        pruneGrants(now.getTime());
        const grantedAt = now.toISOString();
        holds.putGrant({ taskId, machineId, machineName: machine.name, fence, grantedAt });
        issuedGrants.set(issuedKey({ taskId, machineId, grantedAt }), mono());
        return { granted: true };
      }),
    movingTo: (taskId, machineId) => {
      const moving = movingFrom(taskId, machineId);
      return moving ? { fromName: moving.fromName, until: moving.until } : null;
    },
    acknowledged: (taskId, machineId, below) =>
      core.write((fx) => {
        holds.dropGrants(taskId, machineId, below);
        holds.dropOwedStops(taskId, machineId, below);
        // The task no longer waits for it to move: open browsers drop the line.
        if (repos.tasks.get(taskId)) fx.task(taskId);
      }),
    stopOwed: (taskId, machineId, below) => core.write(() => holds.putOwedStop(taskId, machineId, below)),
    owedStops: (machineId) => holds.owedStops(machineId),
    kept: (machineId, fences) =>
      core.write(() => {
        for (const f of fences) holds.dropOwedStops(f.taskId, machineId, f.below);
      }),
    grantedAt: (taskId, machineId) => holds.grantedAt(taskId, machineId),
    cleanedUp: (taskId, machineId, grantedAt) => {
      if (grantedAt === null) return;
      core.write((fx) => {
        holds.dropGrantGivenAt(taskId, machineId, grantedAt);
        if (repos.tasks.get(taskId)) fx.task(taskId);
      });
    },
    get: (taskId) => holds.get(taskId),
    generation: (taskId) => holds.generation(taskId),
    fence: (taskId) => holds.fence(taskId),
    stoppedFence: (taskId) => holds.stoppedFence(taskId),
    stopped: (taskId) => core.write(() => holds.bumpFence(taskId, true)),
    revoke: (taskId, fence) => core.write(() => holds.revoke(taskId, fence)),
    revoked: (taskId, fence) => fence < holds.revokedBelow(taskId),
    floors: () => holds.revokedAll(),
    catchUp: (taskId, below, from) =>
      core.write(() => {
        const seq = holds.fence(taskId);
        if (seq >= below) return null;
        // Read in the same transaction as the raise: a stop made while the machine was asked is seen here, not erased.
        const overtaken = from != null && (seq !== from || holds.stoppedFence(taskId) > from);
        holds.raiseFence(taskId, below);
        return overtaken ? null : holds.fence(taskId);
      }),
    forMachine: (machineId) => holds.forMachine(machineId),

    place(taskId, machineId, actor, opts = {}) {
      core.write((fx) => {
        const task = taskOf(taskId);
        const machine = machineOf(machineId);
        refuseHandOver(task, opts);
        // Back on a machine still to be told it lost the task, or that it was gone: it goes on with it there instead.
        holds.deleteLost(taskId, machineId);
        holds.deleteGone(taskId, machineId);
        const from = opts.from ? machineOf(opts.from) : null;
        if (from) {
          // Told to stop and push now when it is connected, else once it is (sync.ts, giveUpThere).
          loseHold(task, from, `${taskLabel(task)} was moved from ${from.name} to ${machine.name}`);
          endHold(taskId, from);
        }
        holds.insert({ taskId, machineId, heldAt: core.now().toISOString() });
        // Kept once the task is back, so the card still says where it ran. A task that was moved also runs there from
        // now on, whatever was chosen before.
        repos.tasks.update({ ...task, ranOn: ranOnOf(machine), ...(from ? { runOn: machine.id } : {}) });
        if (from) fx.log(taskId, actor, "reassigned", { from: from.name, to: machine.name });
        else fx.log(taskId, actor, "handed_over", { machine: machine.name });
      });
      return deps.detail(taskId);
    },

    inOneWrite: (fn) => core.write(() => fn()),

    unplace(taskId, actor, why = {}, expected) {
      return core.write((fx) => {
        const hold = holds.get(taskId);
        if (!hold) return false;
        if (expected !== undefined && holds.generation(taskId) !== expected) return false;
        const machine = machineOf(hold.machineId);
        // A finished task's hand-back has cleaned up there already; a take-back still has the machine stop and push.
        if (!why.handedBack)
          loseHold(taskOf(taskId), machine, `${taskLabel(taskOf(taskId))} was taken back from ${machine.name}`);
        dropHold(taskId, machine, actor, why, fx);
        return true;
      });
    },

    forgetInstall({ id, instanceId }) {
      core.write((fx) => {
        const named = repos.links.namingMachine(instanceId).map((l) => l.task_id);
        const held = holds.forMachine(id).map((h) => h.taskId);
        for (const taskId of new Set([...named, ...held])) {
          forgetMachineSessions(taskId, instanceId);
          fx.task(taskId);
        }
      });
    },

    toGiveUp: (machineId) => [...holds.lostBy(machineId), ...holds.goneBy(machineId)],
    loss: (taskId, machineId) => holds.loss(taskId, machineId),

    comeBackReplaced(machineId, actor) {
      core.write((fx) => {
        const machine = machineOf(machineId);
        const replacedAt = core.now().toISOString();
        // The task still runs there: the new install has its id, and nothing kept there to lose but the worktree, whose
        // unpushed work the flag below names.
        for (const { taskId } of holds.forMachine(machineId)) {
          const task = repos.tasks.getAny(taskId);
          const started = task?.archivedAt === null && (task.status === "in_progress" || task.status === "review");
          if (started) deps.endMachineRuns?.(machineId, `${machine.name} was replaced by a new install`, taskId);
          if (!task) continue;
          // Losing contact turned it off; on again since, it would start on an install that has nothing set up yet.
          const sailOff = task.status !== "done" && task.sail === true;
          const runsOn = task.runOn ?? repos.projects.get(task.projectId)?.runOn;
          repos.tasks.update({
            ...task,
            ...(runsOn === machineId || task.status === "done" ? {} : { runOn: machineId }),
            ...(started ? { attentionRequest: lostWork(machine.name, task.attentionRequest, replacedAt) } : {}),
            ...(sailOff ? { sail: false } : {}),
          });
          fx.log(taskId, actor, "machine_replaced", { machine: machine.name, started, sailOff });
          fx.task(taskId);
        }
        // The old install can't be told to give up what it lost: it is gone.
        for (const taskId of holds.lostBy(machineId)) {
          holds.deleteLost(taskId, machineId);
          fx.task(taskId);
        }
        for (const taskId of holds.goneBy(machineId)) holds.deleteGone(taskId, machineId);
      });
    },

    stillToTell: (taskId) => holds.lostOf(taskId),

    gaveUp(taskId, machineId, report, seq) {
      core.write((fx) => {
        const loss = holds.loss(taskId, machineId);
        // Only the loss it answers: one since (taken back again after it came back) still waits for its own report.
        const answers = loss !== null && (seq === undefined || seq === null || loss.seq === seq);
        if (loss?.gone) {
          // No task to write the report on.
          if (answers) holds.deleteGone(taskId, machineId);
          return;
        }
        const stays = !loss && holds.get(taskId)?.machineId === machineId;
        // The task left at once, and this is the one report of its move (ADR 0042): there is nothing to wait for after.
        if (answers) holds.deleteLost(taskId, machineId);
        // It keeps the count the give-up carried: nothing it was granted before starts there any more (ADR 0048).
        if (answers && loss) {
          holds.dropGrants(taskId, machineId, loss.seq);
          fx.task(taskId);
        }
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

    position(machineId) {
      machineOf(machineId);
      const sync = holds.sync(machineId);
      return { epoch: sync.epoch, appliedLogId: sync.appliedLogId };
    },

    apply(machineId, response) {
      const from = machineRequester(machineOf(machineId));
      const work = (): ApplyResult => {
        const machine = machineOf(machineId);
        const sync = holds.sync(machineId);
        let cursor = sync.appliedLogId;
        if (sync.epoch !== null && sync.epoch !== response.epoch) {
          // Another log: the machine's database was replaced, and its ids start again. The runs it had going are gone
          // with it: nothing will end them but this.
          cursor = 0;
          deps.endMachineRuns?.(machineId, `${machine.name}'s database was replaced before this run finished`);
        }
        let applied = 0;
        let error: string | null = null;
        for (const stored of response.entries) {
          // Applied before: a connection that dropped after the answer left sends the same entries again.
          if (stored.id <= cursor) continue;
          if (RETIRED_KINDS.has(stored.kind)) {
            cursor = stored.id;
            continue;
          }
          let entry: ChangeLogEntry;
          try {
            entry = readChangeLogEntry(stored);
          } catch (cause) {
            if (!(cause instanceof ChangeLogFormatError)) throw cause;
            error = cause.message;
            break;
          }
          applyEntry(entry, machine);
          cursor = stored.id;
          applied += 1;
        }
        // Each machine is asked every few seconds, and mostly has nothing new.
        if (sync.epoch !== response.epoch || sync.appliedLogId !== cursor)
          holds.setSync({ machineId, epoch: response.epoch, appliedLogId: cursor });
        // What the machine lost stays until it has been told and has answered (gaveUp), never by a read of its log.
        return { applied, appliedLogId: cursor, error, more: error === null && cursor < response.head };
      };
      return asRequester(from, () => core.write(work));
    },
  };
}
