import { taskLabel, type BackupDiffTask, type MovedAway } from "@repo/contracts";

/** "Moved with its project to Personal as #57." under a task the restore can't bring back here. */
export function movedAwayNote(moved: MovedAway): string {
  const now = taskLabel({ number: moved.toNumber, numberPrefix: moved.toNumberPrefix });
  return `Moved with its project to ${moved.board.name} as ${now}, so it is restored there, not here.`;
}

/** What a restore of the whole board replaces: not what it shares with the server's `others` (ADR 0050). */
export const replacedLine = (others: boolean, counts: string): string =>
  others
    ? `Replaces every project, task, plan, label and template on this board with the backup's${counts}. Settings, automations and skills stay as they are, since your other boards use them too.`
    : `Replaces every project, task, plan, label, template, automation and setting on this board with the backup's${counts}. This machine's own setup (the backup folder, the T3 token, Sail's pause) stays.`;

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
  return `${these} moved with their project to another board since: ${where}. Replacing the board brings back a second copy of them here, beside the one on that board.`;
}
