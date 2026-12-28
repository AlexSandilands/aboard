import type { TaskDetail, TaskStatus } from "@repo/contracts";

import { isPlanRequired, useMoveTask } from "~/state/mutations";
import { moveUpdate } from "./automation.logic";

/**
 * Moves the task, opening the plan editor when the server says it needs a plan first. The fallback hangs off the
 * promise rather than a per-call `onError`: a card's menu unmounts when an item is picked, and TanStack Query drops
 * per-call callbacks once the component that made the call is gone. `onMoved` runs once the server has moved it.
 */
export function useSetTaskStatus(
  task: Pick<TaskDetail, "id" | "status" | "gate">,
  onOpenPlanEditor: () => void,
  onMoved?: (status: TaskStatus) => void,
) {
  const { mutateAsync: moveTask } = useMoveTask();
  return (status: TaskStatus) => {
    if (status === task.status) return;
    // Other failures are toasted (and the move rolled back) by useMoveTask itself.
    // Into Planned, the owner approves the task as they see it here.
    moveTask({ id: task.id, ...moveUpdate(task, status) }).then(
      () => onMoved?.(status),
      (error: unknown) => {
        if (isPlanRequired(error)) onOpenPlanEditor();
      },
    );
  };
}
