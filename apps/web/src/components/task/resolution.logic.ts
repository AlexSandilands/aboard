import { taskLabel } from "@repo/contracts";
import type { TaskResolution, TaskSummary } from "@repo/contracts";

/** Short card/panel label: "Done by #4", "Duplicate of #4", "Won't do"; null for open tasks. */
export function resolutionLabel(task: Pick<TaskSummary, "resolution" | "resolvedBy">): string | null {
  const by = task.resolvedBy ? ` ${taskLabel(task.resolvedBy)}` : "";
  switch (task.resolution) {
    case "completed":
      return by ? `Done by${by}` : "Done elsewhere";
    case "duplicate":
      return by ? `Duplicate of${by}` : "Duplicate";
    case "wont_do":
      return "Won't do";
    case null:
      return null;
  }
}

/** Title of the picker dialog for resolutions that point at another task. */
export function closeDialogTitle(
  tasks: ReadonlyArray<Pick<TaskSummary, "number">>,
  resolution: Exclude<TaskResolution, "wont_do">,
): string {
  const what = tasks.length === 1 ? taskLabel(tasks[0]!) : `${tasks.length} tasks`;
  return resolution === "completed" ? `Close ${what} as done by…` : `Close ${what} as a duplicate of…`;
}

const MAX_CANDIDATES = 50;

/**
 * Tasks the picker offers as the delivering/original task: every other task matching `query` (by "#n", number
 * or title words), the closing task's (or the first closing task's) project first, then newest first. A closing
 * epic's own tasks are left out.
 */
export function closeCandidates(
  tasks: ReadonlyArray<TaskSummary>,
  self: ReadonlyArray<Pick<TaskSummary, "id" | "projectId">>,
  query: string,
): TaskSummary[] {
  const q = query.trim().toLowerCase();
  const number = /^#?(\d+)$/.exec(q);
  const words = q.split(/\s+/).filter(Boolean);
  const matches = (task: TaskSummary) => {
    if (!q) return true;
    if (number && task.number === Number(number[1])) return true;
    const haystack = `${taskLabel(task)} ${task.title}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  };
  // An epic can't be closed against one of its own tasks.
  return tasks
    .filter((task) => !self.some((s) => s.id === task.id || s.id === task.parent?.id) && matches(task))
    .sort((a, b) => {
      const sameA = a.projectId === self[0]?.projectId ? 0 : 1;
      const sameB = b.projectId === self[0]?.projectId ? 0 : 1;
      return sameA - sameB || b.number - a.number;
    })
    .slice(0, MAX_CANDIDATES);
}

/** An epic's tasks that closing it closes too, as won't do: those on the board that aren't done or archived. */
export function epicOpenTasks(
  tasks: ReadonlyArray<TaskSummary>,
  epicId: string,
): Array<Pick<TaskSummary, "id" | "number" | "numberPrefix" | "title">> {
  return tasks
    .filter((t) => t.parent?.id === epicId && t.status !== "done" && t.archivedAt === null)
    .sort((a, b) => a.number - b.number);
}

/** The confirmation before closing an epic that still has open tasks. */
export function closeEpicConfirmText(
  epic: Pick<TaskSummary, "number" | "numberPrefix">,
  open: ReadonlyArray<Pick<TaskSummary, "number" | "numberPrefix">>,
  resolution: TaskResolution,
  by: Pick<TaskSummary, "number" | "numberPrefix"> | null,
): { title: string; description: string; confirmLabel: string } {
  const how =
    resolution === "wont_do"
      ? "as won't do"
      : resolution === "duplicate"
        ? `as a duplicate${by ? ` of ${taskLabel(by)}` : ""}`
        : `as done${by ? ` by ${taskLabel(by)}` : ""}`;
  const these = open.length === 1 ? "its open task" : `its ${open.length} open tasks`;
  return {
    title: `Close ${taskLabel(epic)} ${how}?`,
    description:
      `Closing ${taskLabel(epic)} also closes ${these} as won't do; its done tasks stay as they finished. ` +
      "Reopening one of them later reopens the epic.",
    confirmLabel: open.length === 1 ? "Close both" : `Close all ${open.length + 1}`,
  };
}
