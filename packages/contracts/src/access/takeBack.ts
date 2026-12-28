import { taskTarget } from "../delivery.ts";
import type { TaskSummary } from "../schemas.ts";
import { notStartedYet } from "./approvals.ts";

// What an approved task may do by itself, and how the owner stops it when the yes wasn't theirs (ADR 0056).

type MergeFields = Parameters<typeof taskTarget>[0] & Pick<TaskSummary, "autoMerge">;

/** How a task's pull request may merge without the owner: into its epic's branch unasked, elsewhere once flagged for auto-merge. */
export const mergesUnasked = (task: MergeFields): "epic" | "flag" | null =>
  taskTarget(task).source === "epic" ? "epic" : task.autoMerge === true ? "flag" : null;

/**
 * How to stop an approved task, by where it is now, to follow "If you didn't say so,". Turning Sail off keeps only a task
 * that hasn't started from starting: it stops no agent at work and no merge. Null for a task that is over.
 */
export function howToStop(task: MergeFields & Pick<TaskSummary, "status" | "archivedAt">): string | null {
  if (task.status === "done" || task.archivedAt !== null) return null;
  const merges = mergesUnasked(task);
  if (task.status === "review") {
    if (merges === "flag") return "turn auto-merge off for it, so its pull request isn't merged";
    if (merges === "epic") return "move it out of Review, so its pull request isn't merged into its epic's branch";
    return "leave its pull request unmerged: nothing merges it without you";
  }
  const start = notStartedYet(task.status)
    ? "turn Sail off for it, or stop its thread or session if it has started"
    : "turn Sail off for it and stop its thread or session";
  if (merges === "flag") return `${start}, and turn auto-merge off`;
  if (merges === "epic") return `${start}, and keep it out of Review, where it merges into its epic's branch`;
  return start;
}
