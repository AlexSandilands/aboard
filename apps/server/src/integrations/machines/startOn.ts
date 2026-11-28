import { AUTOPILOT_START_PLANNED, HANDOVER_KEY_PREFIX } from "@repo/contracts";
import { HandedOverError, type Runner, type RunnerRequest } from "../../autopilot/types.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import type { MachineSync } from "./sync.ts";

// A task set to run on a connected machine goes there when it starts (docs/features/remote-machines.md#choosing-the-machine).
// Starting is Autopilot's Start planned run: until threads and sessions can start on a machine, that is the one way
// work begins somewhere else. Every later run for the task follows the hold.

/** Who hands the task over, in its activity. */
export const START_ACTOR = "autopilot";

/** Where a start handed its task, and whether that machine's own Autopilot starts it there. */
export interface HandedOver {
  machineId: string;
  machineName: string;
  /**
   * The machine runs Autopilot itself (or isn't known not to): its engine starts the task, and the board's run only
   * handed it over. False for a runner from before Autopilot ran there, which the board sends the run to.
   */
  autopilot: boolean;
}

/**
 * Hands the run's task to the machine it is set to run on, before the run starts, when this run starts the task
 * and no machine holds it yet. Throws what the hand-over throws (the machine can't be reached, can't clone the
 * repository), so the run fails with that reason and nothing starts here instead. Null when nothing was handed over.
 *
 * To a machine that runs Autopilot itself, one engine starts the task: the machine's. The board's run gives up its
 * `start:` key for a hand-over one before the task goes, so the machine's own run of the start is the only one with
 * it, and the board's run is never mistaken for an earlier try of the same work (keepFromMachine). The key comes back
 * when the hand-over fails, so the board doesn't start the task again by itself. A machine without Autopilot gets the
 * board's run as a job, under its own key, as before.
 */
export async function handOverAtStart(
  services: Services,
  sync: Pick<MachineSync, "handOver">,
  request: Pick<RunnerRequest, "run">,
  runsAutopilot: (machineId: string) => boolean | null = () => null,
): Promise<HandedOver | null> {
  const { run } = request;
  if (run.automation !== AUTOPILOT_START_PLANNED || !run.taskId || run.dryRun) return null;
  if (services.holds.get(run.taskId)) return null;
  const where = taskRunsOn(services, run.taskId);
  if (!where.machineId) return null;
  const machineName = where.machineName ?? services.machines.get(where.machineId).name;
  const autopilot = runsAutopilot(where.machineId) !== false;
  if (autopilot) services.autopilot.rekey(run.id, `${HANDOVER_KEY_PREFIX}${run.taskId}:${run.id}`);
  try {
    await sync.handOver(run.taskId, where.machineId, START_ACTOR, { forRun: run.id });
  } catch (error) {
    if (autopilot) {
      try {
        services.autopilot.rekey(run.id, run.dedupeKey);
      } catch {
        // Another run has the key meanwhile: it is that run's start.
      }
    }
    throw error;
  }
  return { machineId: where.machineId, machineName, autopilot };
}

/**
 * A board's runner: a run that starts a task set to run on a machine hands it over first (handOverAtStart). When that
 * machine's own Autopilot starts it, nothing more happens here (HandedOverError, which Start planned ends as skipped);
 * sending the run as well would start it twice. Otherwise the run goes on to `next`, which sends a held task's run to
 * its machine.
 */
export function handOverFirst(
  deps: {
    services: () => Services;
    sync: Pick<MachineSync, "handOver">;
    runsAutopilot: (machineId: string) => boolean | null;
  },
  next: Runner,
): Runner {
  return {
    async start(request, update) {
      const handed = await handOverAtStart(deps.services(), deps.sync, request, deps.runsAutopilot);
      if (handed?.autopilot) throw new HandedOverError(handed.machineId, handed.machineName);
      return next.start(request, update);
    },
  };
}
