import {
  taskLabel,
  type BackedUpBoard,
  type BackupCommit,
  type BackupDiffTask,
  type BackupTaskNumber,
  type MovedAway,
} from "@repo/contracts";
import { momentLabel, starterMakesWay } from "./backups.logic";

/** A board to restore, by its folder: the ones on Cortex first, and for the others where they are. */
export const boardChoices = (boards: readonly BackedUpBoard[]): Array<{ value: string; label: string }> =>
  [...boards]
    .sort((a, b) => Number(a.boardId === null) - Number(b.boardId === null))
    .map(({ folder, name, boardId, archived, broughtBackAs }) => {
      const where = boardId ? (archived ? "archived" : null) : broughtBackAs ? "its earlier backups" : "not here now";
      return { value: folder, label: where ? `${name} (${where})` : name };
    });

/** The board to start on: the page's own, else the first. */
export const firstChoice = (boards: readonly BackedUpBoard[], current: string | undefined): string =>
  (boards.find(({ boardId }) => boardId !== null && boardId === current)?.folder ?? boardChoices(boards)[0]?.value) ||
  "";

/** The backups to choose from by their time, to the second where two are of one minute. */
export function timeChoices(
  commits: readonly BackupCommit[],
  now: Date,
  locale?: string,
): Array<{ value: string; label: string }> {
  const labels = commits.map(({ committedAt }) => momentLabel(committedAt, now, locale));
  return commits.map(({ commit, committedAt }, i) => {
    const label = labels[i]!;
    const shared = labels.indexOf(label) !== labels.lastIndexOf(label);
    return { value: commit, label: shared ? momentLabel(committedAt, now, locale, true) : label };
  });
}

/** The backup to restore from: the one picked, else the latest there is. */
export const chosenCommit = (picked: string, commits: readonly BackupCommit[]): string =>
  picked || (commits[0]?.commit ?? "");

/** What is chosen in the window: a board's folder and one of its backups ("" while on the first of each), and tasks in it. */
export interface Choice {
  folder: string;
  commit: string;
  picked: ReadonlySet<BackupTaskNumber>;
}
export const NOTHING_CHOSEN: Choice = { folder: "", commit: "", picked: new Set() };

/**
 * Ticks a task, or takes its tick off. A tick is of the backup it was made in (`shown`): the window stays on that one as
 * newer backups come, or the task would come back from another time than the one looked at.
 */
export function pickTask(
  { picked }: Choice,
  number: BackupTaskNumber,
  shown: { folder: string; commit: string },
): Choice {
  const next = new Set(picked);
  if (!next.delete(number)) next.add(number);
  return { ...shown, picked: next };
}

/** The ticked tasks that can be restored as the backup and the board are now: one in the list, and not held back. */
export const pickedNow = (
  picked: ReadonlySet<BackupTaskNumber>,
  tasks: readonly BackupDiffTask[],
): BackupTaskNumber[] =>
  tasks.filter((task) => picked.has(task.number) && taskHeldBack(task) === null).map(({ number }) => number);

/**
 * Whether what is chosen can be restored. Tasks, and the whole of a board that is here, only once the backup was compared
 * with it (`compared`: read now, for this backup): that is what tells which tasks differ, and which would come back twice.
 */
export const canRestore = (
  what: "tasks" | "board",
  { here, compared, picked }: { here: boolean; compared: boolean; picked: number },
): boolean => (what === "tasks" ? compared && picked > 0 : !here || compared);

/** Why a task can't be picked; null when it can. */
export const taskHeldBack = ({ movedAway, projectOnBoard, projectName }: BackupDiffTask): string | null =>
  movedAway
    ? movedAwayNote(movedAway)
    : projectOnBoard
      ? null
      : `Its project ${projectName ?? ""} isn't on the board.`.replace("  ", " ");

/** "Moved with its project to Personal as #57." under a task the restore can't bring back here. */
export function movedAwayNote(moved: MovedAway): string {
  const now = taskLabel({ number: moved.toNumber, numberPrefix: moved.toNumberPrefix });
  return `Moved ${moved.alone ? "" : "with its project "}to ${moved.board.name} as ${now}, so it is restored there, not here.`;
}

/** What restoring a whole board does. What the boards share only goes back with the only one (ADR 0050). */
export function wholeBoardLine(
  name: string,
  { here, others, replacesStarter }: { here: boolean; others: boolean; replacesStarter: boolean },
): string {
  if (!here) {
    const rest = replacesStarter ? starterMakesWay(1) : "The boards you have don't change.";
    return `${name} is added as a board of its own, as it was then. ${rest}`;
  }
  return others
    ? `${name} goes back to how it was then. Anything newer on it is replaced. A copy of how it is now is kept first, and your other boards don't change.`
    : `${name} goes back to how it was then, and Cortex's settings and automations with it. Anything newer is replaced. A copy of how it is now is kept first.`;
}

/** The boards the backup's tasks have moved to since, with how many went to each, most first. */
export function movedAwayBoards(tasks: readonly BackupDiffTask[]): Array<{ name: string; tasks: number }> {
  const boards = new Map<string, { name: string; tasks: number }>();
  for (const task of tasks) {
    if (!task.movedAway) continue;
    const { id, name } = task.movedAway.board;
    const board = boards.get(id) ?? { name, tasks: 0 };
    board.tasks += 1;
    boards.set(id, board);
  }
  return [...boards.values()].sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
}

/** What replacing the whole board does to tasks that live on another board now. */
export function movedAwayWarning(boards: ReadonlyArray<{ name: string; tasks: number }>): string {
  const total = boards.reduce((n, b) => n + b.tasks, 0);
  const where = boards.map((b) => `${b.name} (${b.tasks})`).join(", ");
  const these = total === 1 ? "1 task in this backup has" : `${total} tasks in this backup have`;
  return `${these} moved to another board since: ${where}. Restoring the board brings back a second copy of them here, beside the one on that board.`;
}
