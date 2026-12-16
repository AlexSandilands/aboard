import { BOARD_FILE_EXTENSION, BOARD_FILE_MAX_BYTES, MOVE_PART_BYTES, type BroughtBoards } from "@repo/contracts";

// Bringing boards into Cortex from the old board server's folder or a board file
// (docs/features/board-moves.md#migrating-into-cortex): the pure parts of Settings › Boards.

/** The bytes of a file that part `index` holds: every part is a move part long but the last. */
export function partRange(index: number, size: number): { start: number; end: number } {
  const start = index * MOVE_PART_BYTES;
  return { start, end: Math.min(size, start + MOVE_PART_BYTES) };
}

/** Why a chosen file can't be uploaded, before any of it is; null when it can. */
export function fileProblem(file: { name: string; size: number }): string | null {
  if (!file.name.toLowerCase().endsWith(BOARD_FILE_EXTENSION)) {
    return `That isn't a board file: they end in ${BOARD_FILE_EXTENSION}.`;
  }
  if (file.size < 2) return "That file is empty.";
  if (file.size > BOARD_FILE_MAX_BYTES) return "That file is larger than Cortex takes (8 GB).";
  return null;
}

/** The path typed again matches the folder's, ignoring a slash at the end, so it can be removed. */
export function typedPathMatches(typed: string, dir: string): boolean {
  const plain = (path: string) => path.trim().replace(/[\\/]+$/, "");
  return plain(typed) !== "" && plain(typed) === plain(dir);
}

/** A size in the units people read. */
export function sizeLine(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** What still has to be done by hand once boards are in: folders to choose, machines to connect, worktrees left. */
export function leftToDo(brought: BroughtBoards): number {
  return brought.boards.reduce((n, b) => n + b.folders.length, 0) + brought.machines.length + brought.worktrees.length;
}
