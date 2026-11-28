import {
  AUTOPILOT_START_PLANNED,
  AUTOPILOT_TASK_SESSIONS,
  inQuietHours,
  t3RunWorking,
  type AutopilotEngineSettings,
  type AutopilotLimits,
} from "@repo/contracts";
import type { Services } from "../services/types.ts";

/** Why an agent run can't start, as the engine holds candidates back. */
export type AgentHold = "quiet hours" | "concurrency" | "daily run cap" | "daily spend cap";

/** Local midnight of `now`, for the daily caps. */
export const startOfDay = (now: Date): string =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

const usageAt = (s: Services, at: Date, machineId: string | null = null) => {
  const agents = s.autopilot
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);
  return s.autopilot.usage(agents, startOfDay(at), machineId);
};

type Usage = ReturnType<typeof usageAt>;

const capHold = (engine: AutopilotLimits, usage: Usage): "daily run cap" | "daily spend cap" | null => {
  if (engine.dailyRunCap !== null && usage.started >= engine.dailyRunCap) return "daily run cap";
  if (engine.dailySpendCapUsd !== null && usage.spendUsd >= engine.dailySpendCapUsd) return "daily spend cap";
  return null;
};

const holdOf = (limits: AutopilotLimits, usage: Usage, at: Date): AgentHold | null => {
  if (inQuietHours(limits.quietHours, at.getHours() * 60 + at.getMinutes())) return "quiet hours";
  if (usage.active >= limits.maxConcurrent) return "concurrency";
  return capHold(limits, usage);
};

/** Why an agent run can't start at `at`, or null when it can. */
export function agentHold(s: Services, engine: AutopilotEngineSettings, at: Date): AgentHold | null {
  return holdOf(engine, usageAt(s, at), at);
}

/** The automations whose T3 runs end once their thread is up, with the agent still at work on the task. */
export const STARTS_AGENTS: ReadonlySet<string> = new Set([AUTOPILOT_START_PLANNED, AUTOPILOT_TASK_SESSIONS]);

/**
 * On a board: the agents a machine's Autopilot started in T3 threads that are still at work, by the runs and thread
 * snapshots of its the board has read. Such a run has ended, so `usage` doesn't count it, but the machine's Start planned leaves room for
 * it (startPlanned.ts' workingAgents) as long as its thread works.
 */
function machineWorkingAgents(s: Services, machineId: string, at: Date): number {
  return s.holds.forMachine(machineId).filter((hold) => {
    let task;
    try {
      task = s.tasks.summary(hold.taskId);
    } catch {
      return false;
    }
    if (task.kind === "epic" || task.archivedAt !== null) return false;
    const run = s.autopilot
      .runsForTask(task.id, 20)
      .find((r) => STARTS_AGENTS.has(r.automation) && !r.dryRun && r.status !== "queued");
    if (run?.machine?.id !== machineId) return false;
    // The board polls none of a machine's threads: the machine sends a thread's snapshot only when it changes, stamped
    // with the task's last change. So the copy here is the machine's latest word as of the board's read, however long
    // ago the task was stamped, and a busy thread on one long step keeps its slot as it does on the machine.
    const links = task.links.map((l) =>
      l.kind === "t3_thread" && l.ref.machine && l.snapshot ? { ...l, syncedAt: at.toISOString() } : l,
    );
    return t3RunWorking({ links }, run, at.getTime());
  }).length;
}

/**
 * On a board: why a connected machine's own Autopilot can't start an agent at `at`, as far as the board knows (the
 * machine's limits, its runs the board has read and its agents still at work in T3 threads), or null when it can.
 */
export function machineAgentHold(s: Services, machineId: string, at: Date): AgentHold | null {
  const usage = usageAt(s, at, machineId);
  return holdOf(
    s.autopilot.machineLimits(machineId).limits,
    { ...usage, active: usage.active + machineWorkingAgents(s, machineId, at) },
    at,
  );
}

/**
 * The daily cap reached on `at`'s day, or null. Apart from agentHold, so a full concurrency slot doesn't hide it: a
 * request made then would otherwise wait for a slot and start once the cap resets at midnight.
 */
export function dailyCapHold(
  s: Services,
  engine: AutopilotEngineSettings,
  at: Date,
): "daily run cap" | "daily spend cap" | null {
  return capHold(engine, usageAt(s, at));
}
