import {
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  HANDOVER_KEY_PREFIX,
  type MachinePick,
  type MachineWait,
} from "@repo/contracts";
import { HandedOverError, MachineWaitError, type Runner, type RunnerRequest } from "../../sail/types.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import { messageOf } from "../util.ts";
import type { FleetIntegration } from "./index.ts";
import { pickFor, type PickFleet } from "./picking.ts";
import type { FleetSync } from "./sync.ts";

// A task set to run on a connected machine goes there when it starts (docs/features/fleet.md#choosing-the-machine).
// Starting is Sail's Start planned run: until threads and sessions can start on a machine, that is the one way
// work begins somewhere else. Every later run for the task follows the hold. A cloud server, which starts no agent, hands
// over a task Orchestrate asked for a session on in the same way, when no machine holds it.

/** Who hands the task over, in its Logbook. */
export const START_ACTOR = "sail";

/** Where a start handed its task, and whether that machine's own Sail starts it there. */
export interface HandedOver {
  machineId: string;
  machineName: string;
  /**
   * The machine runs Sail itself (or isn't known not to): its engine starts the task, and the board's run only
   * handed it over. False for a runner from before Sail ran there, which the board sends the run to.
   */
  sail: boolean;
}

/**
 * Hands the run's task to the machine it is set to run on, before the run starts, when this run starts the task
 * and no machine holds it yet. Throws what the hand-over throws (the machine can't be reached, can't clone the
 * repository), so the run fails with that reason and nothing starts here instead. Null when nothing was handed over.
 *
 * To a machine that runs Sail itself, one engine starts the task: the machine's. The board's run gives up its
 * `start:` key for a hand-over one in the step that records the hold, so the machine's own run of the start is the only
 * one with it, and the board's run is never mistaken for an earlier try of the same work (keepFromMachine). Until then
 * the key keeps the board from starting the task again while the hand-over goes on (a clone can take minutes), and a
 * hand-over that fails leaves it where it was. A machine without Sail gets the board's run as a job, under its own
 * key, as before.
 */
export async function handOverAtStart(
  services: Services,
  sync: Pick<FleetSync, "handOver">,
  request: Pick<RunnerRequest, "run">,
  runsSail: (machineId: string) => boolean | null = () => null,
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
  const sail = runsSail(machineId) !== false;
  const handOverKey = `${HANDOVER_KEY_PREFIX}${run.taskId}:${run.id}`;
  // Recorded only once this start is the one handing the task over: one that lost the race leaves the winner's pick.
  let recorded = false;
  try {
    await sync.handOver(run.taskId, machineId, START_ACTOR, {
      forRun: run.id,
      ...(sail ? { onHeld: () => void services.sail.rekey(run.id, handOverKey) } : {}),
      ...(picked
        ? {
            owned: () => {
              services.machinePicks.picked(taskId, { id: machineId, name: machineName }, picked.reason, {
                actor: START_ACTOR,
                // This run starts it there itself (Cortex, ADR 0042): the machine has nothing to ask first.
                ...(sail ? {} : { goAhead: true }),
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
  return { machineId, machineName, sail };
}

/**
 * Whether the machine a task is set to run on can take it now: what a cloud server's Start planned asks first
 * (cloudPlacement). False with no machine, and for one that hasn't said which projects it has yet, since a hand-over
 * would only be refused.
 */
export function canTakeNow(services: Services, fleet: PickFleet, taskId: string): boolean {
  if (services.holds.get(taskId)) return false;
  const { machineId, any } = taskRunsOn(services, taskId);
  // On Any machine: whether some machine can take it now.
  if (!machineId && any) return pickFor(services, fleet, taskId, new Date()).machineId !== null;
  if (!machineId) return false;
  const project = services.projects.get(services.tasks.summary(taskId).projectId);
  if (fleet.waitFor(machineId, project) !== null || fleet.can(machineId, "sail") === null) return false;
  const choosesFolders = fleet.can(machineId, "checkouts") !== false && !fleet.clonesProjects(machineId);
  return !choosesFolders || fleet.checkouts(machineId) !== null;
}

/** Why a machine that just failed to take a task can't have it now, asked after looking at it again; null when it can. */
export async function waitAfterFailure(
  services: Services,
  fleet: Pick<FleetIntegration, "waitFor" | "refresh">,
  taskId: string,
  machineId: string,
): Promise<MachineWait | null> {
  await fleet.refresh(machineId);
  const project = services.projects.get(services.tasks.summary(taskId).projectId);
  return fleet.waitFor(machineId, project);
}

/**
 * A board's runner: a run that starts a task set to run on a machine hands it over first (handOverAtStart). When that
 * machine's own Sail starts it, nothing more happens here (HandedOverError, which Start planned ends as skipped);
 * sending the run as well would start it twice. Otherwise the run goes on to `next`, which sends a held task's run to
 * its machine.
 *
 * On a cloud server (`waitOn`), a hand-over that failed because the machine went away meanwhile isn't a failed start:
 * the task waits for it (MachineWaitError).
 */
export function handOverFirst(
  deps: {
    services: () => Services;
    sync: Pick<FleetSync, "handOver">;
    runsSail: (machineId: string) => boolean | null;
    waitOn?: (taskId: string, machineId: string) => Promise<MachineWait | null>;
    /** A cloud server's pick for a task on Any machine (picking.ts). */
    pick?: (taskId: string) => MachinePick;
  },
  next: Runner,
): Runner {
  return {
    async start(request, update) {
      const handed = await handOverAtStart(deps.services(), deps.sync, request, deps.runsSail, deps.pick).catch(
        async (error: unknown) => {
          if (error instanceof MachineWaitError) throw error;
          const { taskId } = request.run;
          const machineId = deps.waitOn && taskId ? taskRunsOn(deps.services(), taskId).machineId : null;
          // Deleted or unreadable meanwhile: the hand-over's own error says it.
          const wait = machineId ? await deps.waitOn!(taskId!, machineId).catch(() => null) : null;
          throw wait ? new MachineWaitError(wait.detail) : error;
        },
      );
      if (handed?.sail) throw new HandedOverError(handed.machineId, handed.machineName);
      return next.start(request, update);
    },
  };
}
