import {
  SAIL_START_PLANNED,
  minuteOfDayIn,
  startOfDayIn,
  SAIL_TASK_SESSIONS,
  inQuietHours,
  t3RunWorking,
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
  started: number;
  spendUsd: number;
  waiting: number;
}

/** Why an agent run can't start, as the engine holds candidates back. */
export type AgentHold = "quiet hours" | "concurrency" | "daily run cap" | "daily spend cap";

/** Local midnight of `now`, for the daily caps. */
export const startOfDay = (now: Date): string =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

/** The zone a machine's quiet hours and days go by; null for this server's own, and until the machine has said. */
const zoneOf = (s: Services, machineId: string | null): string | null =>
  machineId ? s.fleet.get(machineId).timeZone : null;

const usageAt = (s: Services, at: Date, machineId: string | null = null) => {
  const agents = s.sail
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);
  const zone = zoneOf(s, machineId);
  return s.sail.usage(agents, zone ? startOfDayIn(zone, at).toISOString() : startOfDay(at), machineId);
};

type Usage = ReturnType<typeof usageAt>;

const capHold = (engine: SailLimits, usage: Usage): "daily run cap" | "daily spend cap" | null => {
  if (engine.dailyRunCap !== null && usage.started >= engine.dailyRunCap) return "daily run cap";
  if (engine.dailySpendCapUsd !== null && usage.spendUsd >= engine.dailySpendCapUsd) return "daily spend cap";
  return null;
};

const holdOf = (limits: SailLimits, usage: Usage, at: Date, zone: string | null = null): AgentHold | null => {
  const minute = zone ? minuteOfDayIn(zone, at) : at.getHours() * 60 + at.getMinutes();
  if (inQuietHours(limits.quietHours, minute)) return "quiet hours";
  if (usage.active >= limits.maxConcurrent) return "concurrency";
  return capHold(limits, usage);
};

/** Why an agent run can't start at `at` by this board's own limits, leaving out what the machine's other boards use. */
export function ownAgentHold(s: Services, engine: SailEngineSettings, at: Date): AgentHold | null {
  const usage = usageAt(s, at);
  return holdOf(engine, { ...usage, active: usage.active + s.sail.agentsElsewhere() }, at);
}

/**
 * Why an agent run can't start at `at`, or null when it can. Agents the server's other boards have at work fill this
 * board's slots too: they run on the same computer (ADR 0033).
 */
export function agentHold(s: Services, engine: SailEngineSettings, at: Date): AgentHold | null {
  const own = ownAgentHold(s, engine, at);
  if (own) return own;
  const usage = usageAt(s, at);
  const share = s.sail.machineShare(at);
  if (!share) return null;
  if (roomOnMachine(share, usage.active) <= 0) return "concurrency";
  return capHold(share.totals, {
    active: usage.active + share.active,
    started: usage.started + share.started,
    spendUsd: usage.spendUsd + share.spendUsd,
  });
}

/**
 * How many more agents this board's Sail could start at `at`: none in its quiet hours, past a daily cap or while paused,
 * else its limit less those at work, and its turn of the machine's limit for all its boards (roomOnMachine). `working`:
 * its agents still at work whose run has ended (startPlanned.ts' workingAgents: T3 threads, terminal sessions), which
 * fill a slot as Start planned counts them. What a runner reports with its heartbeat (fleet/runner/share.ts'
 * freeSlotsOnMachine).
 */
export function freeSlots(s: Services, engine: SailEngineSettings, at: Date, working = 0): number {
  if (s.sail.status().paused || agentHold(s, engine, at) !== null) return 0;
  const atWork = usageAt(s, at).active + working;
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
 * counts: a Done task frees its slot even while the machine still holds it because its thread runs on.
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
    return t3RunWorking(machineThreadsSeen(task, at), run, at.getTime());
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
 * Why Cortex can't start an agent on a machine at `at` (the machine's limits, its runs and its agents still at work
 * in T3 threads), or null when it can. Its quiet hours and its day are by the machine's own clock.
 */
export function machineAgentHold(s: Services, machineId: string, at: Date): AgentHold | null {
  const usage = usageAt(s, at, machineId);
  const active = usage.active + machineWorkingAgents(s, machineId, at);
  const own = holdOf(s.sail.machineLimits(machineId).limits, { ...usage, active }, at, zoneOf(s, machineId));
  if (own) return own;
  // A machine that works for several boards: what the others have taken of it counts too.
  const share = s.sail.machineShareOn(machineId, at);
  if (!share) return null;
  if (roomOnMachine(share, active) <= 0) return "concurrency";
  return capHold(share.totals, {
    active: active + share.active,
    started: usage.started + share.started,
    spendUsd: usage.spendUsd + share.spendUsd,
  });
}

/** A board's runs on a machine today, by the machine's day. */
export const machineUsageToday = (s: Services, machineId: string, at: Date): { started: number; spendUsd: number } =>
  usageAt(s, at, machineId);

/**
 * The daily cap reached on `at`'s day, or null. Apart from agentHold, so a full concurrency slot doesn't hide it: a
 * request made then would otherwise wait for a slot and start once the cap resets at midnight. With `machineId`, by the
 * machine's own runs and day. On a machine that works for several boards, what the others ran today counts towards the
 * machine's caps for all of them too.
 */
export function dailyCapHold(
  s: Services,
  limits: SailLimits,
  at: Date,
  machineId: string | null = null,
): "daily run cap" | "daily spend cap" | null {
  const usage = usageAt(s, at, machineId);
  const own = capHold(limits, usage);
  if (own) return own;
  const share = machineId ? s.sail.machineShareOn(machineId, at) : s.sail.machineShare(at);
  if (!share) return null;
  return capHold(share.totals, {
    ...usage,
    started: usage.started + share.started,
    spendUsd: usage.spendUsd + share.spendUsd,
  });
}
