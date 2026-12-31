import {
  SAIL_ACTIVE_STATUSES,
  SAIL_START_PLANNED,
  agentTakesPlace,
  isUnapproved,
  outForReview,
  type TaskSummary,
} from "@repo/contracts";
import { taskRunsOn } from "../services/machines/runOn.ts";
import type { Services } from "../services/types.ts";
import { machineWorkingAgents, roomOnMachine, STARTS_AGENTS } from "./limits.ts";
import { liveAgent } from "./liveAgent.ts";
import { pausedItself } from "./pauseText.ts";

// How much room Sail has for agents (docs/features/sail.md#engine-settings-and-pause): what is at work on this server and on each
// machine, and whether Start planned would start a task once there is room. Start planned decides by it, and so do
// the board host, server moves and the Any machine picks.

/** Why a task can't be started, or null when it can. The same rules decide the candidates and re-check them. */
export function notStartable(task: TaskSummary): string | null {
  if (task.kind === "epic") return "it's an epic";
  if (task.manual) return "it's a manual task";
  if (task.archivedAt !== null) return "it's archived";
  if (task.status !== "planned") return "it's no longer in Planned";
  if (task.sail !== true) return "its Sail flag isn't On";
  // A machine holding a task that is still in Planned took it when a start went there and then didn't get going (the
  // run failed, or the agent never moved it). Starting it again sends the run to that machine (remoteWork.runner), so it
  // is startable like any other; once the agent has moved it, it is no longer in Planned.
  if (task.progress.total === 0) return "it has no plan";
  if (task.blocked) return "it's blocked by unfinished tasks";
  if (isUnapproved(task)) return "it needs approval";
  return null;
}

/**
 * How many agents Start planned and Task sessions started are still working. A headless run is a running run, which the engine counts
 * itself. A T3 or terminal run ends once its thread or terminal has started, so this counts the tasks (In Progress, In Review where the agent
 * runs its review loop, or still Planned when the thread hasn't moved them yet) whose latest such run began a
 * T3 thread or terminal session that is still busy: working, waiting on subagents, or waiting on the user, and not
 * settled or archived (`agentTakesPlace`), except one only waiting beside the open PR of a task in Review. A
 * snapshot only counts as evidence when the live poll took it after the run ended: the launch-time poll sees a thread
 * that hasn't run yet ("idle"). Without one, or when the poll stopped refreshing it, the thread counts for ten minutes
 * from the run's end or the snapshot. The slot frees when the thread idles, finishes, fails, settles or is archived, or
 * the task is Done, archived or back in Backlog. A run that failed at the grace period still counts: its thread may yet move
 * the task.
 */
export function workingAgents(services: Services, now: Date): number {
  const at = now.getTime();
  const open = (["planned", "in_progress", "review"] as const).flatMap((status) =>
    services.tasks.summaries({ status }),
  );
  return open.filter((task) => {
    // A task turned manual mid-run still counts: nothing stops its agent, so its slot is taken while the thread works.
    if (task.kind === "epic" || task.archivedAt !== null) return false;
    const run = services.sail
      .runsForTask(task.id, 20)
      .find((r) => STARTS_AGENTS.has(r.automation) && !r.dryRun && r.status !== "queued");
    // A run a machine's Sail made takes that machine's room, not this server's.
    if (!run || run.machine) return false;
    return agentTakesPlace(task, run, at, outForReview(task, services.reviews.effectiveAutoReview(task.id)));
  }).length;
}

/** One per entry into Planned, so moving a task out and back in is another try. */
export const startKey = (task: TaskSummary) => `start:${task.id}:${task.statusChangedAt}`;

/** The agent automations, whose runs take room. */
export const agentKeys = (services: Services) =>
  services.sail
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);

/** Every agent Sail has at work on this server for a board: its runs, and the threads they started that still work. */
export const agentsAtWork = (services: Services, now: Date): number =>
  services.sail.agentsGoing(agentKeys(services)) + workingAgents(services, now);

/** Why Start planned itself starts nothing for the task: off, in Preview, or paused by itself in its project. */
export function startPlannedOff(services: Services, task: TaskSummary): string | null {
  const { sail } = services;
  const automation = sail.automations().find((a) => a.key === SAIL_START_PLANNED);
  if (!automation) return "Start planned is gone";
  const resolved = sail.resolve(automation, task.projectId, task.parent?.id ?? null);
  // Whose own setting it is, so the user knows which to change: it wins over the one for all projects, whatever that says.
  const whose = resolved.source === "project" ? " for its project" : resolved.source === "epic" ? " for its epic" : "";
  if (!resolved.enabled) return `Start planned tasks is off${whose}`;
  const paused = pausedItself(services, SAIL_START_PLANNED, task.projectId);
  if (paused) return paused;
  return resolved.preview ? `Start planned tasks is in Preview${whose}, so it starts nothing` : null;
}

/**
 * Whether Start planned would start `task` once there is room: it can be started, its attempt isn't spent, no agent may
 * still be at work on it, and the automation is on for it, not in preview and not paused there. Why not is
 * `whyNotStarting`'s to say, by these same rules.
 */
export const wouldStart = (services: Services, task: TaskSummary): boolean =>
  notStartable(task) === null &&
  !services.sail.hasRun(SAIL_START_PLANNED, startKey(task), false) &&
  startPlannedOff(services, task) === null &&
  liveAgent(services, task.id) === null;

/** A Planned task on a machine: held by it, or set or picked to run there and held by none. */
interface PlannedThere {
  task: TaskSummary;
  held: boolean;
  /** Cortex's own start of it is going, whose hand-over is still to come. */
  starting: boolean;
}

const plannedAt = new WeakMap<Services, { stamp: string; by: ReadonlyMap<string, PlannedThere[]> }>();

/**
 * The Planned tasks of each machine. Kept until something is written: a page that shows every machine's room asks for
 * each of them, on every board the machine works for, and where each task runs takes several reads.
 */
function plannedByMachine(services: Services): ReadonlyMap<string, PlannedThere[]> {
  const stamp = services.tasks.stamp();
  const kept = plannedAt.get(services);
  if (kept && kept.stamp === stamp) return kept.by;
  const by = new Map<string, PlannedThere[]>();
  for (const task of services.tasks.summaries({ status: "planned" })) {
    const holder = services.holds.get(task.id)?.machineId ?? null;
    const machineId = holder ?? taskRunsOn(services, task.id).machineId;
    if (!machineId) continue;
    const starting =
      !holder &&
      services.sail
        .runsForTask(task.id, 20)
        .some(
          (r) =>
            r.automation === SAIL_START_PLANNED && !r.machine && !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status),
        );
    const there = by.get(machineId) ?? [];
    there.push({ task, held: holder !== null, starting });
    by.set(machineId, there);
  }
  if (stamp !== null) plannedAt.set(services, { stamp, by });
  return by;
}

/**
 * What the board has taken of a machine, as far as it knows: its runs and agents at work there, the tasks it handed it
 * that haven't started, and those on their way to it. `wanting` says whether it has more of its tasks to start there.
 * `starting` are tasks this pass is deciding on: a held one among them isn't counted as waiting, or its own start would
 * need a second slot.
 */
export function machineTaken(
  services: Services,
  machineId: string,
  now: Date,
  starting: ReadonlySet<string> = new Set(),
): { taken: number; wanting: boolean; pending: number } {
  const { sail } = services;
  const planned = plannedByMachine(services).get(machineId) ?? [];
  // One that won't start there (its attempt spent, the automation off or paused for it) would take the room for ever.
  const held = planned.flatMap((p) => (p.held && wouldStart(services, p.task) ? [p.task] : []));
  const waiting = held.filter((task) => !starting.has(task.id));
  // Cortex's own start of a task set to run on the machine is one too, until the hand-over that comes with it. Once the
  // machine holds the task, the start counts as its active run (`sail.usage`, ADR 0042), in Planned or out of it.
  const onTheWay = planned.filter((p) => p.starting);
  const active = sail.agentsGoing(agentKeys(services), machineId);
  const taken = active + machineWorkingAgents(services, machineId, now) + waiting.length + onTheWay.length;
  // Only a task Start planned would start takes a turn: one that is blocked, say, would hold the other boards back.
  const wanting = held.length > 0 || planned.some((p) => !p.held && wouldStart(services, p.task));
  return { taken, wanting, pending: waiting.length + onTheWay.length };
}

/**
 * How many more tasks a machine can start now, as far as the board knows: its limit, less what the board has taken of
 * it (machineTaken). On a machine that works for several boards, also the machine's limit for all of them, less what
 * the others have taken, with boards taking turns (roomOnMachine).
 */
export function machineRoom(services: Services, machineId: string, now: Date): number {
  return machineRoomOf(services, machineId, now).room;
}

/**
 * machineRoom, with how many of the tasks it counts the machine holds or is being handed without having started them
 * (`pending`): what the machine's own count of its free slots doesn't know of yet (picking.ts).
 */
export function machineRoomOf(
  services: Services,
  machineId: string,
  now: Date,
  starting?: ReadonlySet<string>,
): { room: number; pending: number } {
  const { taken, pending } = machineTaken(services, machineId, now, starting);
  const own = services.sail.machineLimits(machineId).limits.maxConcurrent - taken;
  const room = Math.max(0, Math.min(own, roomOnMachine(services.sail.machineShareOn(machineId, now), taken)));
  return { room, pending };
}
