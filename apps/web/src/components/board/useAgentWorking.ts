import type { Machine, TaskSummary } from "@repo/contracts";
import { machineOffline } from "~/components/task/runOn.logic";
import { useFleetSelect } from "~/state/fleet";
import { useBoardSelect } from "~/state/queries";
import { isAgentWorking } from "./agentWorking.logic";

const offlineIds = (machines: readonly Machine[]) => machines.filter(machineOffline).map((machine) => machine.id);

/** Whether an agent is working on any of these tasks (`isAgentWorking`); re-renders only when that changes. */
export function useAgentWorking(tasks: ReadonlyArray<TaskSummary>): boolean {
  const offline = useFleetSelect(offlineIds);
  return useBoardSelect((board) => tasks.some((task) => isAgentWorking(task, board.sail.active, offline))) ?? false;
}
