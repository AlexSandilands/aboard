import type { TaskHold, TaskSummary } from "@repo/contracts";
import { useMachineProjectT3, useMachines } from "~/state/machines";
import { useBoard } from "~/state/queries";
import { askMachineT3, heldT3Entry } from "./machineT3.logic";

/**
 * The T3 Code entry of a task a machine holds, or of a Backlog task handed to its machine at launch (`hold` is then that
 * machine, sessionMachine): on, or off with why (heldT3Entry). Null for a task whose thread starts in the board's own T3
 * Code. Reads the machine's answer only while `enabled` (the menu is open).
 */
export function useHeldT3Entry(
  task: { hold?: Pick<TaskHold, "machineId" | "machineName"> | null } & Pick<TaskSummary, "projectId">,
  enabled = true,
) {
  const hold = task.hold ?? null;
  // Every hand-off menu calls this, so a task no machine holds doesn't load the machines.
  const machine = useMachines(hold !== null).data?.machines.find((m) => m.id === hold?.machineId);
  const title = useBoard().data?.projects.find((p) => p.id === task.projectId)?.title ?? "The project";
  const project = useMachineProjectT3(hold?.machineId ?? "", task.projectId, {
    enabled: enabled && hold !== null && askMachineT3(machine),
    t3State: machine?.t3?.state ?? null,
  });
  if (!hold) return null;
  return heldT3Entry(hold, machine, project.data, title);
}
