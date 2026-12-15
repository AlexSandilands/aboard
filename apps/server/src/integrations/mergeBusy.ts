import { SAIL_ACTIVE_STATUSES, agentAtWorkOn, taskLabel } from "@repo/contracts";
import type { Services } from "../services/types.ts";

/** How many of a task's runs are looked at for one still going: far more than one task ever has at once. */
const RUNS_LOOKED_AT = 200;

/**
 * What is at work on a task whose PR the server is about to merge (ADR 0034), said as a sentence; null when nothing is.
 * The Merge button warns with it and merges anyway once the user confirms; merge_task_pr refuses with it. Counts a
 * hand-over going, a Sail run queued or running (the board's own or a machine's, as its log reported it) and an agent
 * session or thread that is working.
 */
export function mergeBusy(
  services: Pick<Services, "tasks" | "sail" | "holds" | "fleet">,
  taskId: string,
  handingOver: (taskId: string) => boolean,
): string | null {
  const task = services.tasks.summary(taskId);
  const label = taskLabel(task);
  if (handingOver(taskId)) return `${label} is being handed over to a machine`;
  const run = services.sail
    .runsForTask(taskId, RUNS_LOOKED_AT)
    .find((r) => !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status));
  if (run) {
    const where = run.machine ? ` on ${run.machine.name}` : "";
    return `A Sail run is ${run.status} for ${label}${where}`;
  }
  const agent = agentAtWorkOn(task);
  if (agent) {
    const hold = services.holds.get(taskId);
    const machine = hold ? services.fleet.list().find((m) => m.id === hold.machineId)?.name : undefined;
    return `An agent is at work on ${label}${machine ? ` on ${machine}` : ""}`;
  }
  return null;
}
