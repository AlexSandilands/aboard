import { SAIL_START_PLANNED, HANDOVER_KEY_PREFIX } from "@repo/contracts";
import { HandedOverError, type Runner, type RunnerRequest } from "../../sail/types.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import type { Services } from "../../services/types.ts";
import type { FleetSync } from "./sync.ts";

// A task set to run on a connected machine goes there when it starts (docs/features/fleet.md#choosing-the-machine).
// Starting is Sail's Start planned run: until threads and sessions can start on a machine, that is the one way
// work begins somewhere else. Every later run for the task follows the hold.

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
): Promise<HandedOver | null> {
  const { run } = request;
  if (run.automation !== SAIL_START_PLANNED || !run.taskId || run.dryRun) return null;
  if (services.holds.get(run.taskId)) return null;
  const where = taskRunsOn(services, run.taskId);
  if (!where.machineId) return null;
  const machineName = where.machineName ?? services.fleet.get(where.machineId).name;
  const sail = runsSail(where.machineId) !== false;
  const handOverKey = `${HANDOVER_KEY_PREFIX}${run.taskId}:${run.id}`;
  await sync.handOver(run.taskId, where.machineId, START_ACTOR, {
    forRun: run.id,
    ...(sail ? { onHeld: () => void services.sail.rekey(run.id, handOverKey) } : {}),
  });
  return { machineId: where.machineId, machineName, sail };
}

/**
 * A board's runner: a run that starts a task set to run on a machine hands it over first (handOverAtStart). When that
 * machine's own Sail starts it, nothing more happens here (HandedOverError, which Start planned ends as skipped);
 * sending the run as well would start it twice. Otherwise the run goes on to `next`, which sends a held task's run to
 * its machine.
 */
export function handOverFirst(
  deps: {
    services: () => Services;
    sync: Pick<FleetSync, "handOver">;
    runsSail: (machineId: string) => boolean | null;
  },
  next: Runner,
): Runner {
  return {
    async start(request, update) {
      const handed = await handOverAtStart(deps.services(), deps.sync, request, deps.runsSail);
      if (handed?.sail) throw new HandedOverError(handed.machineId, handed.machineName);
      return next.start(request, update);
    },
  };
}
