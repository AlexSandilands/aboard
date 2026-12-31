import { MOVE_PART_BYTES } from "./moves.ts";
import {
  BOARD_FILE_EXTENSION,
  BOARD_FILE_MAX_BYTES,
  BOARD_FILE_MAX_HEADER_BYTES,
  boardFileBodyBytes,
  parseBoardFileHeader,
  type BoardFileBoard,
  type BoardFileHeader,
  type BringingSail,
} from "./oldBoards.ts";

// Adding a board file from a page or a terminal (docs/features/board-moves.md#board-files): what is said of it before
// any of it is sent, and how it is sent.

/** The bytes of a file that part `index` holds: every part is a move part long but the last. */
export function partRange(index: number, size: number): { start: number; end: number } {
  const start = index * MOVE_PART_BYTES;
  return { start, end: Math.min(size, start + MOVE_PART_BYTES) };
}

/** A part that fails on the way (not refused) is sent again this many times before the upload gives up. */
const PART_TRIES = 3;

/** The part of an `AbortSignal` this needs, whose type this package has no library for. */
interface Stop {
  readonly aborted: boolean;
  throwIfAborted(): void;
}

/**
 * Sends the parts in turn, saying how much is there. Throws what stopped it: a refusal, a part that kept failing, or the
 * cancel, also one that comes as the last part arrives, so a cancelled file is never built.
 */
export async function uploadParts({
  missing,
  send,
  refused,
  onProgress,
  signal,
}: {
  missing: readonly number[];
  send: (index: number) => Promise<unknown>;
  refused: (error: unknown) => boolean;
  onProgress: (fraction: number) => void;
  signal: Stop;
}): Promise<void> {
  for (const [sent, index] of missing.entries()) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await send(index);
        break;
      } catch (error) {
        if (refused(error) || signal.aborted || attempt >= PART_TRIES) throw error;
      }
    }
    signal.throwIfAborted();
    onProgress((sent + 1) / missing.length);
  }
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

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Bytes read at a time while a file's header line is looked for. */
const HEADER_CHUNK_BYTES = 256 * 1024;
const NEWLINE = 10;

/** A file on whichever side it is: a browser's `File`, or one on a computer's disk. */
export interface FileToRead {
  size: number;
  read(start: number, end: number): Promise<Uint8Array>;
  /** The text of some bytes of it. */
  text(blocks: readonly Uint8Array[]): Promise<string> | string;
}

/**
 * What a board file says is in it, from its first line, so nothing is uploaded to see it. Throws with a sentence for the
 * owner: it isn't a board file, a newer version wrote it, or it is cut short. The server checks the rest.
 */
export async function readBoardFileHeader(file: FileToRead): Promise<BoardFileHeader> {
  const blocks: Uint8Array[] = [];
  let end = -1;
  for (let at = 0; at < file.size && at <= BOARD_FILE_MAX_HEADER_BYTES && end < 0; at += HEADER_CHUNK_BYTES) {
    const block = await file.read(at, Math.min(file.size, at + HEADER_CHUNK_BYTES));
    const newline = block.indexOf(NEWLINE);
    if (newline >= 0) end = at + newline;
    blocks.push(newline >= 0 ? block.subarray(0, newline) : block);
  }
  const line = await file.text(blocks);
  const cutShort = new Error("This file is cut short. Copy or download it again.");
  if (end < 0 && line.startsWith('{"format":"boards"')) throw cutShort;
  const header = parseBoardFileHeader(line);
  if (file.size < end + 1 + boardFileBodyBytes(header)) throw cutShort;
  return header;
}

/** What a board that comes holds: `184 tasks in 5 projects`. */
export const holdsLine = ({ tasks, projects }: { tasks: number; projects: number }): string =>
  `${tasks === 0 ? "No tasks" : plural(tasks, "task")} in ${plural(projects, "project")}`;

/** What a board in a file holds, or its size where the file is from before it said how many. */
export const fileBoardLine = (board: Pick<BoardFileBoard, "counts" | "dump" | "images">): string =>
  board.counts ? holdsLine(board.counts) : sizeLine(boardFileBodyBytes({ boards: [board as BoardFileBoard] }));

/**
 * Whether bringing these boards in pauses Sail, said before it is done: where it is on here, or on one of them. What
 * isn't known yet, or an older file doesn't say, counts as on.
 */
export const pausesSail = (
  here: BringingSail | undefined,
  boards: readonly { sail?: boolean | undefined }[],
): boolean => here !== "paused" && (here !== "off" || boards.some(({ sail }) => sail !== false));
