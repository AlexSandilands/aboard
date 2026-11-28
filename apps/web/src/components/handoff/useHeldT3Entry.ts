import type { TaskSummary } from "@repo/contracts";
import { useMachineProjectT3, useMachines } from "~/state/machines";
import { useBoard } from "~/state/queries";
import { askMachineT3, heldT3Entry } from "./machineT3.logic";

/**
 * The T3 Code entry of a task a machine holds: on, or off with why (heldT3Entry). Null for a task the board holds,
 * whose entry follows the board's own T3 Code. Reads the machine's answer only while `enabled` (the menu is open).
 */
export function useHeldT3Entry(task: Pick<TaskSummary, "hold" | "projectId">, enabled = true) {
  const hold = task.hold ?? null;
  const machine = useMachines().data?.machines.find((m) => m.id === hold?.machineId);
  const title = useBoard().data?.projects.find((p) => p.id === task.projectId)?.title ?? "The project";
  const project = useMachineProjectT3(hold?.machineId ?? "", task.projectId, {
    enabled: enabled && hold !== null && askMachineT3(machine),
    t3State: machine?.t3?.state ?? null,
  });
  if (!hold) return null;
  return heldT3Entry(hold, machine, project.data, title);
}
