import { taskTarget } from "../delivery.ts";
import type { TaskSummary } from "../schemas.ts";
import { notStartedYet } from "./approvals.ts";

// What an approved task may do by itself, and how the owner stops it when the yes wasn't theirs (ADR 0056).

type MergeFields = Parameters<typeof taskTarget>[0] & Pick<TaskSummary, "autoMerge">;

/** How a task's pull request may merge without the owner: into its epic's branch unasked, elsewhere once flagged for auto-merge. */
export const mergesUnasked = (task: MergeFields): "epic" | "flag" | null =>
  taskTarget(task).source === "epic" ? "epic" : task.autoMerge === true ? "flag" : null;

/**
 * How to stop an approved task, by where it is now, to follow "If you didn't say so,". Turning Sail off only keeps it from
 * being started from Planned: once it has started, Sail reviews, fixes and merges its pull request whatever the flag
 * says (`prAutomationsApply`, `notMergeable`). Moved back to Backlog it is left alone, by all of them. Moved first and its agent
 * stopped after, so nothing new starts in between. Null for a task that is over.
 */
export function howToStop(task: Pick<TaskSummary, "status" | "archivedAt">): string | null {
  if (task.status === "done" || task.archivedAt !== null) return null;
  return notStartedYet(task.status)
    ? "turn Sail off for it. If it starts first, also move it back to Backlog and stop its thread or session"
    : "turn Sail off for it, move it back to Backlog so Sail leaves its pull request alone, and stop its thread or session";
}
