import { besidesSignOff, taskTarget, type NotMerging, type TaskDetail } from "@repo/contracts";

type SignOffTask = Pick<TaskDetail, "autoMerge" | "awaitsSignOff" | "notMerging" | "status"> &
  Parameters<typeof taskTarget>[0];

/**
 * What the panel says of the requests PR reviewers made of the user (sail.md#sign-off). `asks`: the task would merge
 * without them but for these, so they get the button. `note`: they merge it themselves, so it only says that Never signs
 * them off too.
 */
export function signOffView(task: SignOffTask): { asks: string[]; note: string[] } {
  const waiting = task.status === "done" ? [] : (task.awaitsSignOff ?? []);
  const unasked = task.autoMerge === true || taskTarget(task).source === "epic";
  return unasked ? { asks: waiting, note: [] } : { asks: [], note: waiting };
}

/** Why Sail isn't merging the task, but for the sign-off it waits for where that has a line of its own. */
export function otherBlocker(task: SignOffTask): NotMerging | null {
  if (!task.notMerging || signOffView(task).asks.length === 0) return task.notMerging ?? null;
  const reason = besidesSignOff(task.notMerging.reason);
  return reason === null ? null : { ...task.notMerging, reason };
}
