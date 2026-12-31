import { chosenRunOn, listAllows, resolveRunOn, type ResolvedRunOn } from "@repo/contracts";
import type { Services } from "../types.ts";

// Where a task runs, read in one place on the server (docs/features/fleet.md#choosing-the-machine): the
// task's own choice, then its epic's, then its project's default, then this machine. contracts' resolveRunOn is the
// rule; this reads the task, its epic, its project and the board's machines for it. A task on Any machine, or a list, runs on the
// machine the board picked for it while that pick stands (services/machines/machinePicks.ts), and on none before.

export interface TaskRunsOn extends ResolvedRunOn {
  /** The machine's name; null for this machine. */
  machineName: string | null;
  /** The choice it follows, as it is stored (contracts' chosenRunOn); null for none. */
  chosen: string | null;
  /** On Any machine, the machine the board picked: `machineId` is it. Null before a pick, and for any other choice. */
  picked: { reason: string; at: string } | null;
}

export function taskRunsOn(
  services: Pick<Services, "tasks" | "projects" | "fleet" | "machinePicks">,
  taskId: string,
): TaskRunsOn {
  const task = services.tasks.summary(taskId);
  const project = services.projects.get(task.projectId);
  const machines = new Map(services.fleet.list().map((m) => [m.id, m.name]));
  // The summary carries the epic's choice on a cloud board only: elsewhere an epic has none, though one made from a
  // pinned task may still hold that task's machine, which nothing shows.
  const epicRunOn = task.epicRunOn ?? null;
  const known = (id: string) => machines.has(id);
  const resolved = {
    ...resolveRunOn(task.runOn, project.runOn, known, epicRunOn),
    chosen: chosenRunOn(task.runOn, project.runOn, known, epicRunOn)?.runOn ?? null,
  };
  const pick = resolved.any ? services.machinePicks.standing(taskId) : null;
  // A pick made before the choice became a list that leaves its machine out no longer says where the task goes.
  if (pick && machines.has(pick.machineId) && listAllows(resolved.list, pick.machineId)) {
    return {
      ...resolved,
      machineId: pick.machineId,
      machineName: machines.get(pick.machineId)!,
      picked: { reason: pick.reason, at: pick.pickedAt },
    };
  }
  return {
    ...resolved,
    machineName: resolved.machineId ? (machines.get(resolved.machineId) ?? null) : null,
    picked: null,
  };
}
