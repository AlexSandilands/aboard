import {
  agentTakesPlace,
  outForReview,
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  type SailEngineSettings,
  type SailLimits,
  type TaskSummary,
} from "@repo/contracts";
import type { Services } from "../services/types.ts";

/**
 * On a runner with a store for each of several boards (ADR 0038): what the other stores use of the machine. `waiting`
 * is how many of them have tasks waiting to start, which take turns with this one when the machine is nearly full.
 */
export interface OthersOnMachine {
  active: number;
  waiting: number;
}

/** Local midnight of `now`, for what Sail did today. */
export const startOfDay = (now: Date): string =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

/** Agent runs going now: this server's own, or a machine's. */
const activeRuns = (s: Services, at: Date, machineId: string | null = null): number => {
  const agents = s.sail
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);
  return s.sail.usage(agents, at.toISOString(), machineId).active;
};

/**
 * Whether no agent run can start at `at`: this board is at its limit, or the machine at its limit for all its boards.
 * Agents the server's other boards have at work fill this board's slots too: they run on the same computer (ADR 0033).
 */
export function agentsFull(s: Services, engine: SailEngineSettings, at: Date): boolean {
  const active = activeRuns(s, at);
  if (active + s.sail.agentsElsewhere() >= engine.maxConcurrent) return true;
  return roomOnMachine(s.sail.machineShare(at), active) <= 0;
}

/**
 * How many more agents this board's Sail could start at `at`: none while paused, else its limit less those at work, and
 * its turn of the machine's limit for all its boards (roomOnMachine). `working`: its agents still at work whose run has
 * ended (startPlanned.ts' workingAgents: T3 threads, terminal sessions), which fill a slot as Start planned counts them.
 * What a runner reports with its heartbeat (fleet/runner/share.ts' freeSlotsOnMachine).
 */
export function freeSlots(s: Services, engine: SailEngineSettings, at: Date, working = 0): number {
  if (s.sail.status().paused) return 0;
  const atWork = activeRuns(s, at) + working;
  const own = engine.maxConcurrent - atWork - s.sail.agentsElsewhere();
  return Math.max(0, Math.min(own, roomOnMachine(s.sail.machineShare(at), atWork)));
}

/**
 * On a runner with several boards' stores: how many more agents this board may start under the machine's limit for
 * all of them, with `atWork` its own. While another board has work waiting, a board takes no more than its share of the
 * machine, so a busy board can't keep a small one waiting; the board with fewer at work goes first. Infinity with no
 * such limit.
 */
export function roomOnMachine(share: (OthersOnMachine & { totals: SailLimits }) | null, atWork: number): number {
  if (!share) return Number.POSITIVE_INFINITY;
  const free = share.totals.maxConcurrent - atWork - share.active;
  if (share.waiting === 0) return Math.max(0, free);
  const fair = Math.max(1, Math.ceil(share.totals.maxConcurrent / (share.waiting + 1)));
  return Math.max(0, Math.min(free, fair - atWork));
}

/** The automations whose T3 runs end once their thread is up, with the agent still at work on the task. */
export const STARTS_AGENTS: ReadonlySet<string> = new Set([SAIL_START_PLANNED, SAIL_TASK_SESSIONS]);

/** The statuses in which a task's agent takes a slot. */
const OPEN_STATUSES: ReadonlySet<string> = new Set(["planned", "in_progress", "review"]);

/**
 * The agents Sail started on a machine in T3 threads that are still at work, by its runs and the thread snapshots read
 * from the machine. Such a run has ended, so `usage` doesn't count it, but Start planned leaves room for it
 * (startPlanned.ts' workingAgents) as long as its thread works. Only an open task (Planned, In Progress or Review)
 * counts: a Done task frees its slot even while the machine still holds it because its thread runs on, and one in
 * Review with its PR open frees it once its agent only watches that PR (`agentTakesPlace`).
 */
export function machineWorkingAgents(s: Services, machineId: string, at: Date): number {
  return s.holds.forMachine(machineId).filter((hold) => {
    let task;
    try {
      task = s.tasks.summary(hold.taskId);
    } catch {
      return false;
    }
    if (task.kind === "epic" || task.archivedAt !== null || !OPEN_STATUSES.has(task.status)) return false;
    const run = s.sail
      .runsForTask(task.id, 20)
      .find((r) => STARTS_AGENTS.has(r.automation) && !r.dryRun && r.status !== "queued");
    if (!run || s.sail.workedOn(run) !== machineId) return false;
    const reviewing = outForReview(task, s.reviews.effectiveAutoReview(task.id));
    return agentTakesPlace(machineThreadsSeen(task, at), run, at.getTime(), reviewing);
  }).length;
}

/**
 * The task's links with each machine's T3 thread seen at `at`: its snapshot is the machine's latest word as of Cortex's
 * last read of its links (fleet/cortex/sync.ts), and a machine reports a thread only when it changes, so a busy thread on one
 * long step stays busy rather than going unseen after ten minutes.
 */
const machineThreadsSeen = (task: Pick<TaskSummary, "links">, at: Date): Pick<TaskSummary, "links"> => ({
  links: task.links.map((l) =>
    l.kind === "t3_thread" && l.ref.machine && l.snapshot ? { ...l, syncedAt: at.toISOString() } : l,
  ),
});

/**
 * Whether Cortex can't start another agent on a machine at `at`: its limit is reached, by its runs and its agents still
 * at work in T3 threads, or what the other boards it works for have taken of it leaves no room.
 */
export function machineAgentsFull(s: Services, machineId: string, at: Date): boolean {
  const active = activeRuns(s, at, machineId) + machineWorkingAgents(s, machineId, at);
  if (active >= s.sail.machineLimits(machineId).limits.maxConcurrent) return true;
  return roomOnMachine(s.sail.machineShareOn(machineId, at), active) <= 0;
}
