import {
  type Backups,
  BOARD_FILE_EXTENSION,
  BOARD_FILE_MAX_BYTES,
  BOARD_FILE_MAX_HEADER_BYTES,
  FIRST_RUN_FROM,
  MOVE_PART_BYTES,
  boardFileBodyBytes,
  parseBoardFileHeader,
  type BoardFileBoard,
  type BoardFileHeader,
  type BringingSail,
  type HeldNote,
  type HeldTask,
  type OldBoardsView,
} from "@repo/contracts";
import { rowOf, type FoldedGroup } from "../shell/foldedList.logic";

// Bringing boards into Cortex from the old board server's folder or a board file
// (docs/features/board-moves.md#migrating-into-cortex): the pure parts of Settings › Boards.

/** The bytes of a file that part `index` holds: every part is a move part long but the last. */
export function partRange(index: number, size: number): { start: number; end: number } {
  const start = index * MOVE_PART_BYTES;
  return { start, end: Math.min(size, start + MOVE_PART_BYTES) };
}

/**
 * The repositories the boards of a file were backed up to, while Cortex has no backup itself. The result is kept in the
 * browser, so one may have been connected since; until the server says so, it hasn't.
 */
export const backupsLeft = (
  backups: readonly string[],
  now: Pick<Backups, "repository"> | undefined,
): readonly string[] => (now?.repository ? [] : backups);

/** A part that fails on the way (not refused) is sent again this many times before the upload gives up. */
const PART_TRIES = 3;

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
  signal: AbortSignal;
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

/**
 * What a board file says is in it, from its first line, so nothing is uploaded to see it. Throws with a sentence for the
 * owner: it isn't a board file, a newer version wrote it, or it is cut short. The server checks the rest.
 */
export async function readBoardFileHeader(file: Blob): Promise<BoardFileHeader> {
  const blocks: Uint8Array<ArrayBuffer>[] = [];
  let end = -1;
  for (let at = 0; at < file.size && at <= BOARD_FILE_MAX_HEADER_BYTES && end < 0; at += HEADER_CHUNK_BYTES) {
    const block = new Uint8Array(await file.slice(at, at + HEADER_CHUNK_BYTES).arrayBuffer());
    const newline = block.indexOf(NEWLINE);
    if (newline >= 0) end = at + newline;
    blocks.push(newline >= 0 ? block.subarray(0, newline) : block);
  }
  const line = await new Blob(blocks).text();
  const cutShort = new Error("This file is cut short. Copy or download it again.");
  if (end < 0 && line.startsWith('{"format":"boards"')) throw cutShort;
  const header = parseBoardFileHeader(line);
  if (file.size < end + 1 + boardFileBodyBytes(header)) throw cutShort;
  return header;
}

/** What a board that comes holds: `184 tasks in 5 projects`. */
export const holdsLine = ({ tasks, projects }: { tasks: number; projects: number }): string =>
  `${tasks === 0 ? "No tasks" : plural(tasks, "task")} in ${plural(projects, "project")}`;

/** "since 25 Dec", from a day as the server writes it, with the year when it isn't this one. */
function sinceLine(day: string, now: Date, locale?: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return `since ${day}`;
  return `since ${date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(date.getUTCFullYear() === now.getFullYear() ? {} : { year: "numeric" }), timeZone: "UTC" })}`;
}

/** More lines of a kind than this on a board fold away behind their count. */
const NOTES_SHOWN = 3;

/**
 * A board's lines: those shown as they are, and the lists that fold. `dismissing`: Dismiss is on offer, which tells the
 * server every folder's line was read (`DismissOldBoardsInput.shown`), so none of them folds.
 */
export function boardLines(
  { notes, folders }: { notes: readonly string[]; folders: readonly string[] },
  { dismissing }: { dismissing: boolean },
): { shown: string[]; folded: { label: string; lines: readonly string[] }[] } {
  const lists = [
    { label: `${notes.length} notes on its projects and tasks`, lines: notes, folds: notes.length > NOTES_SHOWN },
    {
      label: `${folders.length} project folders to check`,
      lines: folders,
      folds: !dismissing && folders.length > NOTES_SHOWN,
    },
  ];
  return {
    shown: lists.flatMap(({ lines, folds }) => (folds ? [] : lines)),
    folded: lists.filter(({ folds }) => folds).map(({ label, lines }) => ({ label, lines })),
  };
}

export interface HeldList {
  label: string;
  explanation?: string;
  groups: FoldedGroup[];
}

/**
 * The tasks machines held, by machine, then what is said of them in sentences: what the owner asked of one meanwhile,
 * and everything of a result from before the tasks came as data. Nothing where there is none.
 */
export function heldLists(held: readonly HeldNote[], now = new Date(), locale?: string): HeldList[] {
  const tasks = held.filter((note): note is HeldTask => typeof note !== "string");
  const lines = held.filter((note) => typeof note === "string");
  // By prefix, as two machines can have one name.
  const byMachine = new Map<string | null, { name: string; prefix: string | null; theirs: HeldTask[] }>();
  for (const task of tasks) {
    const group = byMachine.get(task.prefix);
    if (group) group.theirs.push(task);
    else {
      const name = task.machine ?? "a machine that was removed";
      byMachine.set(task.prefix, { name, prefix: task.prefix, theirs: [task] });
    }
  }
  const machines = [...byMachine.values()];
  const named = ({ name, prefix }: { name: string; prefix: string | null }) =>
    prefix !== null && machines.filter((other) => other.name === name).length > 1 ? `${name} (${prefix})` : name;
  const lists: HeldList[] = [];
  if (tasks.length > 0) {
    const only = machines.length === 1 ? machines[0]!.name : undefined;
    const one = tasks.length === 1;
    lists.push({
      label: `${plural(tasks.length, "task")} ${one ? "was" : "were"} held by ${only ?? `${machines.length} machines`}`,
      explanation: `${one ? "It comes" : "They come"} as the board last knew ${one ? "it" : "them"}: changes made on ${only ?? "their machine"} after that aren't brought.`,
      groups: machines.map(({ theirs, ...machine }) => ({
        ...(only === undefined ? { heading: `${plural(theirs.length, "task")} on ${named(machine)}` } : {}),
        rows: theirs.map(({ task, title, since }) => ({ number: task, title, detail: sinceLine(since, now, locale) })),
      })),
    });
  }
  if (lines.length > 0) {
    lists.push({
      // Most are something the owner asked for that wasn't carried out.
      label:
        lines.length === 1
          ? "1 note on a held task: it may need doing again here"
          : `${lines.length.toLocaleString()} notes on held tasks: some may need doing again here`,
      groups: [{ rows: lines.map(rowOf) }],
    });
  }
  return lists;
}

/** The same of a board in a file, by its size where the file is from before it said how many. */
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

export type OldBoardsState = "reading" | "failed" | "refused" | "ready" | "brought";

/**
 * Where the boards from before Cortex stand, or null when there is nothing to do: no old folder here, or no board in it.
 * A failed refresh keeps what was read.
 */
export function oldBoardsState(read: { data: OldBoardsView | undefined; error: Error | null }): OldBoardsState | null {
  if (!read.data) return read.error ? "failed" : "reading";
  if (!read.data.found) return null;
  if (read.data.brought) return "brought";
  const { refusal, boards, unreadable } = read.data.report;
  if (refusal !== null) return "refused";
  return boards.length + unreadable.length > 0 ? "ready" : null;
}

type FoundOldBoards = Extract<OldBoardsView, { found: true }>;

/** The line that offers the old boards. */
export function oldBoardsOffer({ boards, unreadable }: FoundOldBoards["report"]): { title: string; line: string } {
  if (boards.length === 0) {
    const one = unreadable.length === 1;
    return {
      title: `Your old board${one ? "" : "s"} can't be read`,
      line: `${plural(unreadable.length, "board")} from before Cortex ${one ? "is" : "are"} still in the old folder on this computer.`,
    };
  }
  const one = boards.length === 1;
  const tasks = boards.reduce((sum, { counts }) => sum + counts.tasks, 0);
  return {
    title: `Bring in your board${one ? "" : "s"} from before Cortex?`,
    line: `${plural(boards.length, "board")} with ${tasks === 0 ? "no tasks" : plural(tasks, "task")} ${one ? "is" : "are"} still in the old folder on this computer.`,
  };
}

/** The line after they came, with what is left to do by hand. */
export function oldBoardsLeft(
  brought: NonNullable<FoundOldBoards["brought"]>,
  { removed, unreadable }: { removed: boolean; unreadable: number },
): { title: string; line: string } {
  const sum = (of: "held" | "folders") => brought.boards.reduce((n, board) => n + board[of].length, 0);
  const [machines, held, folders] = [brought.machines.length, sum("held"), sum("folders")];
  // They went with the folder: there is nothing left to commit or copy.
  const worktrees = removed ? 0 : brought.worktrees.length;
  const backups = brought.backups.length;
  const left = [
    machines > 0 ? `${plural(machines, "machine")} still ${machines === 1 ? "has" : "have"} to join` : null,
    backups > 0
      ? `the ${backups === 1 ? "backup" : "backups"} to GitHub ${backups === 1 ? "has" : "have"} to be connected again`
      : null,
    // Lines, not tasks: one held task can have another for what was asked of it meanwhile.
    held > 0 ? `there ${held === 1 ? "is" : "are"} ${plural(held, "note")} to read on tasks a machine held` : null,
    folders > 0 ? `${plural(folders, "project folder")} ${folders === 1 ? "isn't" : "aren't"} set` : null,
    unreadable > 0 ? `${plural(unreadable, "board")} couldn't be read` : null,
    worktrees > 0
      ? `${plural(worktrees, "worktree")} ${worktrees === 1 ? "has" : "have"} work that isn't committed or pushed`
      : null,
    removed ? null : "the old folder is still on this computer",
  ].filter((part) => part !== null);
  const said = left.length > 1 ? `${left.slice(0, -1).join(", ")}, and ${left.at(-1)}` : (left[0] ?? "");
  const count = brought.boards.length;
  return {
    title: count === 1 ? "Your old board is here" : `Your ${count} old boards are here`,
    line: said ? `${said[0]!.toUpperCase()}${said.slice(1)}.` : "",
  };
}

/** The line under Download everything naming the boards it leaves out, as they can't be read; null when none. */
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
