import type { Machine, TaskSummary } from "@repo/contracts";
import { machineOffline } from "~/components/task/runOn.logic";
import { useFleetSelect } from "~/state/fleet";
import { useBoardSelect } from "~/state/queries";
import { type AtWork, isAgentWorking, isSailWorking, type OfflineMachine, workingLink } from "./agentWorking.logic";

const NONE: ReadonlyArray<OfflineMachine> = [];

/** The ids alone, so that the rest of a machine changing re-renders nothing. */
const offlineMachines = (machines: readonly Machine[]): ReadonlyArray<OfflineMachine> => {
  const offline = machines.filter(machineOffline).map(({ id, instanceId }) => ({ id, instanceId }));
  return offline.length > 0 ? offline : NONE;
};

/** The machines whose agents' last word is out of date, for `isAgentWorking`. */
export const useOfflineMachines = (): ReadonlyArray<OfflineMachine> => useFleetSelect(offlineMachines);

/** Whether an agent is working on any of these tasks (`isAgentWorking`); re-renders only when that changes. */
export function useAgentWorking(tasks: ReadonlyArray<TaskSummary>): boolean {
  const offline = useOfflineMachines();
  return useBoardSelect((board) => tasks.some((task) => isAgentWorking(task, board.sail.active, offline))) ?? false;
}

/** What is at work on a task, for the mark its card shows. */
export function useAtWork(task: TaskSummary): AtWork {
  const offline = useOfflineMachines();
  const sail = useBoardSelect((board) => isSailWorking(task, board.sail.active, offline)) ?? false;
  return { link: workingLink(task, offline), sail };
}
