import {
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  taskTarget,
  type MachinePick,
  type MachineWait,
} from "@repo/contracts";
import { MachineWaitError, type Runner, type RunnerRequest } from "../../sail/types.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { Services } from "../../services/types.ts";
import { messageOf } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import { pickFor, type PickFleet } from "./picking.ts";
import type { FleetSync } from "./sync.ts";

// A task set to run on a connected machine goes there when it starts (docs/features/fleet.md#choosing-the-machine).
// Starting is Sail's Start planned run: until threads and sessions can start on a machine, that is the one way
// work begins somewhere else. Every later run for the task follows the hold. A cloud server, which starts no agent, hands
// over a task Orchestrate asked for a session on in the same way, when no machine holds it.

/** Who hands the task over, in its Logbook. */
export const START_ACTOR = "sail";

/** Where a start handed its task. */
export interface HandedOver {
  machineId: string;
  machineName: string;
}

/**
 * Hands the run's task to the machine it is set to run on, before the run starts, when this run starts the task
 * and no machine holds it yet. Throws what the hand-over throws (the machine can't be reached, can't clone the
 * repository), so the run fails with that reason and nothing starts here instead. Null when nothing was handed over.
 * The run then goes to the machine as a job, carrying the task (ADR 0042).
 */
export async function handOverAtStart(
  services: Services,
  sync: Pick<FleetSync, "handOver">,
  request: Pick<RunnerRequest, "run">,
  pick?: (taskId: string) => MachinePick,
): Promise<HandedOver | null> {
  const { run } = request;
  const begins =
    run.automation === SAIL_START_PLANNED || (run.automation === SAIL_TASK_SESSIONS && !services.sail.runsAgents());
  if (!begins || !run.taskId || run.dryRun) return null;
  const taskId = run.taskId;
  if (services.holds.get(run.taskId)) return null;
  const where = taskRunsOn(services, run.taskId);
  // On Any machine, the machine is picked now, with the latest word of each (ADR 0039). None can take it: the task
  // waits, and the attempt isn't spent.
  const picked = where.any && !where.machineId && pick ? pick(run.taskId) : null;
  if (picked && !picked.machineId) throw new MachineWaitError(picked.reason);
  const machineId = picked?.machineId ?? where.machineId;
  if (!machineId) return null;
  const machineName = picked?.name ?? where.machineName ?? services.fleet.get(machineId).name;
  // Recorded only once this start is the one handing the task over: one that lost the race leaves the winner's pick.
  let recorded = false;
  try {
    await sync.handOver(run.taskId, machineId, START_ACTOR, {
      forRun: run.id,
      ...(picked
        ? {
            owned: () => {
              services.machinePicks.picked(taskId, { id: machineId, name: machineName }, picked.reason, {
                actor: START_ACTOR,
              });
              recorded = true;
            },
          }
        : {}),
    });
  } catch (error) {
    if (!picked) throw error;
    // Another start took it first: what it says is why this one waits.
    if (!recorded) throw new MachineWaitError(messageOf(error));
    // The next pass picks again, this machine too if it can take the task by then.
    services.machinePicks.failed(run.taskId, machineId);
    throw new MachineWaitError(`${machineName} couldn't take it (${messageOf(error)}); the board picks again`);
  }
  return { machineId, machineName };
}

/** Why the machine can't take the task now, from what it last said: its project and target branch count. */
function taskWait(
  services: Services,
  fleet: Pick<FleetIntegration, "waitFor">,
  taskId: string,
  machineId: string,
): MachineWait | null {
  const task = services.tasks.summary(taskId);
  return fleet.waitFor(machineId, services.projects.get(task.projectId), undefined, taskTarget(task));
}

/**
 * Whether the machine a task is set to run on can take it now: what a cloud server's Start planned asks first
 * (cloudPlacement). False with no machine, and for one that hasn't said which projects it has yet, since a hand-over
 * would only be refused.
 */
export const canTakeNow = (services: Services, fleet: PickFleet, taskId: string): boolean =>
  !services.holds.get(taskId) && whyNotTaken(services, fleet, taskId) === null;

/** Why no machine can take the task now: the one it is on or set to run on, or on Any machine none of them; null when one can. */
export function whyNotTaken(services: Services, fleet: PickFleet, taskId: string): string | null {
  const where = taskRunsOn(services, taskId);
  const held = services.holds.get(taskId);
  const machineId = held?.machineId ?? where.machineId;
  if (!machineId) {
    if (!where.any) return "no machine is chosen for it";
    const pick = pickFor(services, fleet, taskId, new Date());
    return pick.machineId ? null : pick.reason;
  }
  const wait = taskWait(services, fleet, taskId, machineId);
  if (wait) return wait.detail;
  // It has the task already, so there is nothing more to hear of it.
  if (held) return null;
  const name = where.machineName ?? services.fleet.get(machineId).name;
  if (fleet.can(machineId, "sail") === null) return `${name} hasn't said yet what it can do`;
  const choosesFolders = fleet.can(machineId, "checkouts") !== false && !fleet.clonesProjects(machineId);
  return choosesFolders && fleet.checkouts(machineId) === null ? `${name} hasn't said yet which projects it has` : null;
}

/** Why a machine that just failed to take a task can't have it now, asked after looking at it again; null when it can. */
export async function waitAfterFailure(
  services: Services,
  fleet: Pick<FleetIntegration, "waitFor" | "refresh">,
  taskId: string,
  machineId: string,
): Promise<MachineWait | null> {
  await fleet.refresh(machineId);
  return taskWait(services, fleet, taskId, machineId);
}

/**
 * Cortex's runner: a run that starts a task set to run on a machine hands it over first (handOverAtStart), then goes on
 * to `next`, which sends a held task's run to its machine.
 *
 * With `waitOn`, a hand-over that failed because the machine went away meanwhile isn't a failed start:
 * the task waits for it (MachineWaitError).
 */
export function handOverFirst(
  deps: {
    services: () => Services;
    sync: Pick<FleetSync, "handOver">;
    waitOn?: (taskId: string, machineId: string) => Promise<MachineWait | null>;
    /** A cloud server's pick for a task on Any machine (picking.ts). */
    pick?: (taskId: string) => MachinePick;
  },
  next: Runner,
): Runner {
  return {
    async start(request, update) {
      await handOverAtStart(deps.services(), deps.sync, request, deps.pick).catch(async (error: unknown) => {
        if (error instanceof MachineWaitError) throw error;
        const { taskId } = request.run;
        const machineId = deps.waitOn && taskId ? taskRunsOn(deps.services(), taskId).machineId : null;
        // Deleted or unreadable meanwhile: the hand-over's own error says it.
        const wait = machineId ? await deps.waitOn!(taskId!, machineId).catch(() => null) : null;
        throw wait ? new MachineWaitError(wait.detail) : error;
      });
      return next.start(request, update);
    },
  };
}
