import {
  TASK_MOVE_MAX,
  taskLabel,
  type BoardList,
  type TaskMovePreview,
  type TaskMoveResult,
  type TaskSummary,
} from "@repo/contracts";
import {
  allOf,
  count,
  listed,
  lostLinkRow,
  missingImagesNotes,
  moveTargets,
  renumberedNotes,
  takenBackNote,
  type MoveNote,
} from "~/components/boards/movePreview.logic";
import { rowOf } from "~/components/settings/shell/foldedList.logic";
import type { MovingTasks } from "~/state/ui";

/*
 * Moving tasks to another board of the server (docs/features/project-moves.md#moving-single-tasks): who is offered it,
 * which tasks go, what the preview says, and what the move did.
 */

/** Only whoever may make and change boards moves tasks between them, and only when there is another one to move to. */
export const canMoveTasks = (list: BoardList | undefined): boolean => !!list?.canManage && moveTargets(list).length > 0;

/** An epic holds other tasks and an archived one is put away: neither moves by itself. */
export const movesToBoard = (task: Pick<TaskSummary, "kind" | "archivedAt">): boolean =>
  task.kind !== "epic" && task.archivedAt === null;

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

/** "Moves 3 tasks and 2 images" */
export const movesLine = (preview: Pick<TaskMovePreview, "tasks" | "images">): string =>
  listed([count(preview.tasks.length, "task"), preview.images ? count(preview.images, "image") : null]);

/** What the owner approved was for the project it was in, so every task that moves needs a yes again. */
export const approvalLine = (tasks: number): string =>
  tasks === 1
    ? "No agent starts on it there until you approve it again."
    : "No agent starts on them there until you approve them again.";

/** What the move changes about the tasks and those that stay, each with how many; empty parts are left out. */
export function previewNotes(preview: TaskMovePreview): MoveNote[] {
  const board = preview.to ? `“${preview.to.name}”` : "the other board";
  const epics = preview.lostLinks.filter((link) => link.kind === "epic");
  const links = preview.lostLinks.filter((link) => link.kind !== "epic");
  const notes: MoveNote[] = [
    ...renumberedNotes(preview.renumbered, preview.tasks.length, board),
    {
      title: `${count(epics.length, "task")} ${epics.length === 1 ? "leaves its epic" : "leave their epics"}, which ${epics.length === 1 ? "stays" : "stay"} here.`,
      rows: epics.map(lostLinkRow),
    },
    {
      title:
        links.length === 1
          ? "1 link to a task that stays is dropped."
          : `${links.length} links to tasks that stay are dropped.`,
      rows: links.map(lostLinkRow),
    },
    {
      title: `${count(preview.sailOff.length, "task")} ${preview.sailOff.length === 1 ? "loses its" : "lose their"} Sail flag.`,
      rows: preview.sailOff.map(rowOf),
    },
    {
      title: `${count(preview.sailFlagsOff.length, "task")} that ${preview.sailFlagsOff.length === 1 ? "stays loses its" : "stay lose their"} Sail flag, with a blocker that isn't done.`,
      rows: preview.sailFlagsOff.map(rowOf),
    },
    {
      title: `${count(preview.branchesCleared.length, "task")} ${preview.branchesCleared.length === 1 ? "loses its" : "lose their"} target branch, as the project there isn't of the same repository.`,
      rows: preview.branchesCleared.map(({ task, branch }) => ({ ...rowOf(task), detail: branch })),
    },
    {
      title: `${count(preview.machinesCleared.length, "task")} can't run on ${preview.machinesCleared.length === 1 ? "its" : "their"} machine there, and ${preview.machinesCleared.length === 1 ? "follows the project's choice" : "follow their project's choice"}.`,
      rows: preview.machinesCleared.map(rowOf),
    },
    takenBackNote(preview.takenBack),
  ];
  return [...notes.filter((note) => note.rows.length > 0), ...missingImagesNotes(preview.missingImages)];
}

/** "#12 is #57 on “Personal”." for one, "Moved 3 tasks to “Personal”." for several, with images that had no file. */
export function resultLine({ board, tasks, images }: TaskMoveResult): string {
  const [only] = tasks;
  const moved =
    tasks.length === 1 && only
      ? only.from === only.to
        ? `${only.to} is on “${board.name}” now, with the same number.`
        : `${only.from} is ${only.to} on “${board.name}” now.`
      : `Moved ${count(tasks.length, "task")} to “${board.name}”.`;
  return images.missing ? `${moved} ${count(images.missing, "image")} had no file to copy.` : moved;
}

/** Each task's number there, those with a new one first; null for one task, which the line above says. */
export function resultNumbers({ tasks }: Pick<TaskMoveResult, "tasks">): MoveNote | null {
  if (tasks.length < 2) return null;
  const changed = tasks.filter((t) => t.from !== t.to);
  return {
    title:
      changed.length === 0
        ? "All of them kept their numbers."
        : changed.length === tasks.length
          ? `${allOf(tasks.length)} got new numbers.`
          : `${changed.length} of them got ${changed.length === 1 ? "a new number" : "new numbers"}.`,
    rows: [...changed, ...tasks.filter((t) => t.from === t.to)].map((t) => ({
      number: t.from === t.to ? t.to : `${t.from} → ${t.to}`,
      title: t.title,
    })),
  };
}
