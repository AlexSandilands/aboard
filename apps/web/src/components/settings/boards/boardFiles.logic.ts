import {
  BOARD_FILE_EXTENSION,
  BOARD_FILE_MAX_BYTES,
  FIRST_RUN_FROM,
  MOVE_PART_BYTES,
  type OldBoardsView,
} from "@repo/contracts";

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

/**
 * What the old folder's row shows, or null for no row (no old folder here). "reading" and "failed" hold the place of
 * Bring them in while the scan runs or can't be read, so a link to it (the first run's) lands there however late the
 * report comes. A failed refresh keeps what was read.
 */
export function oldBoardsRow(read: {
  data: OldBoardsView | undefined;
  error: Error | null;
}): "reading" | "failed" | "bring" | "brought" | null {
  if (!read.data) return read.error ? "failed" : "reading";
  if (!read.data.found) return null;
  return read.data.brought ? "brought" : "bring";
}

/** The line under Export of every board naming the boards it leaves out, as they can't be read; null when none. */
export function leftOutLine(boards: readonly { name: string; error: string | null }[]): string | null {
  const names = boards.filter((b) => b.error !== null).map((b) => b.name);
  return names.length === 0 ? null : `Left out, as they can't be read: ${names.join(", ")}.`;
}

/**
 * Settings opened by the desktop's first run (`?from=first-run`, `OLD_BOARDS_FIRST_RUN_PATH`): its Bring them in takes
 * the untouched starter board's place (docs/features/board-moves.md#a-first-runs-bring).
 */
export const openedByFirstRun = (search: object): boolean => (search as { from?: unknown }).from === FIRST_RUN_FROM;

/** What Bring them in sends: nothing but for the first run's, so any other bring works as it always has. */
export const bringBody = (replaceStarter: boolean): { replaceStarter?: true } =>
  replaceStarter ? { replaceStarter: true } : {};
