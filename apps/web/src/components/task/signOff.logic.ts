import { besidesSignOff, type NotMerging, type TaskDetail } from "@repo/contracts";

type SignOffTask = Pick<TaskDetail, "awaitsSignOff" | "notMerging" | "status">;

/**
 * The requests PR reviewers made of the user that the panel shows with the button (sail.md#sign-off), whoever merges the
 * task: signed off, the next review doesn't ask them again.
 */
export const signOffAsks = (task: SignOffTask): string[] => (task.status === "done" ? [] : (task.awaitsSignOff ?? []));

/** Why Sail isn't merging the task, but for the sign-off it waits for where that has a line of its own. */
export function otherBlocker(task: SignOffTask): NotMerging | null {
  if (!task.notMerging || signOffAsks(task).length === 0) return task.notMerging ?? null;
  const reason = besidesSignOff(task.notMerging.reason);
  return reason === null ? null : { ...task.notMerging, reason };
}
