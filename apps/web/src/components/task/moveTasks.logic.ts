import { TASK_MOVE_MAX, taskLabel, type BoardList, type TaskMovePreview, type TaskSummary } from "@repo/contracts";
import { moveTargets } from "~/components/boards/movePreview.logic";
import type { MovingTasks } from "~/state/ui";

/*
 * Moving tasks to another board of the server (docs/features/project-moves.md#moving-single-tasks): who is offered it,
 * which tasks go, and where each goes.
 */

/** Only whoever may make and change boards moves tasks between them, and only when there is another one to move to. */
export const canMoveTasks = (list: BoardList | undefined): boolean => !!list?.canManage && moveTargets(list).length > 0;

/** An epic holds other tasks and an archived one is put away: neither moves by itself. */
export const movesToBoard = (task: Pick<TaskSummary, "kind" | "archivedAt">): boolean =>
  task.kind !== "epic" && task.archivedAt === null;

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "3 tasks", or a single one by its number. */
export const movingName = (tasks: MovingTasks["tasks"]): string =>
  tasks.length === 1 ? taskLabel(tasks[0]!) : count(tasks.length, "task");

/** Which of the picked cards stay, as they can't move by themselves; null when all of them go. */
export const skippedLine = (skipped: number): string | null =>
  skipped === 0
    ? null
    : `${count(skipped, "epic or archived task", "epics and archived tasks")} of your pick ${skipped === 1 ? "stays" : "stay"} here.`;

/** Why these can't be asked for at all; null when they can. */
export const tooManyLine = (tasks: number): string | null =>
  tasks > TASK_MOVE_MAX ? `At most ${TASK_MOVE_MAX} tasks move at a time. Pick fewer of them.` : null;

/** The projects as the user has placed them, at once: the server's answer to a choice comes after it. */
export const placed = (
  { projects, targets }: Pick<TaskMovePreview, "projects" | "targets">,
  chosen: Readonly<Record<string, string>>,
): TaskMovePreview["projects"] =>
  projects.map((project) => ({
    ...project,
    into: targets.find((target) => target.id === chosen[project.id]) ?? project.into,
  }));

/** Under a project's choice: why it was made, or that the user has to make it. */
export function targetHint(project: TaskMovePreview["projects"][number]): string {
  const { into, match, title } = project;
  if (into === null)
    return `No project there is the same as ${title}. Choose one for ${project.tasks === 1 ? "it" : "them"}.`;
  if (match?.id !== into.id) return "Chosen by you.";
  return { id: "The same project.", repository: "It has the same repository.", general: "General goes to General." }[
    match.why
  ];
}

/** Whether every project's tasks have one to go into. */
export const allPlaced = (preview: Pick<TaskMovePreview, "projects">): boolean =>
  preview.projects.every((project) => project.into !== null);
