import type { AttentionReason, TaskStatus, TaskSummary } from "@repo/contracts";
import { laneRows, STATUS_ORDER, type Lane } from "./board.logic";

/*
 * Which columns shrink to narrow strips when the board is too narrow for all five, and the grid that makes. The board
 * works it out once (useColumnStrips) and every lane reads the same grid, so they can't disagree.
 */

/** The least a column is wide while it shows its cards. */
export const COLUMN_MIN_WIDTH = 240;
export const STRIP_WIDTH = 48;
/**
 * Narrower than this (a phone, or a panel at its widest) the board has room for hardly more than one column, so strips
 * would only take some of it: it scrolls sideways instead. Wider than a phone held upright, and narrower than what a
 * 1280 px laptop has left beside the sidebar and a panel at its first width.
 */
export const STRIPS_MIN_BOARD_WIDTH = 440;

/** The quieter columns, in the order they shrink. In Progress and Review never do. */
const SHRINK_ORDER: ReadonlyArray<TaskStatus> = ["done", "backlog", "planned"];

const canShrink = (status: TaskStatus) => SHRINK_ORDER.includes(status);

/** What the board has to lay its columns out in, in px. */
export interface BoardSpace {
  /** What the columns, the gaps between them and the padding share. */
  width: number;
  /** Both sides together. */
  padding: number;
  gap: number;
}

/** The least width the five columns take with `strips` of them shrunk. */
export function columnsMinWidth(strips: number, { padding, gap }: Pick<BoardSpace, "padding" | "gap">): number {
  const columns = STATUS_ORDER.length;
  return padding + gap * (columns - 1) + strips * STRIP_WIDTH + (columns - strips) * COLUMN_MIN_WIDTH;
}

/** How many columns have to shrink for the rest to keep their minimum width: all that can, when even that won't do. */
export function stripCount(space: BoardSpace): number {
  if (space.width < STRIPS_MIN_BOARD_WIDTH) return 0;
  for (let count = 0; count < SHRINK_ORDER.length; count += 1) {
    if (columnsMinWidth(count, space) <= space.width) return count;
  }
  return SHRINK_ORDER.length;
}

export interface StripState {
  /** How many columns the board's width asks to shrink. */
  count: number;
  /** Columns the user opened, oldest first. */
  opened: ReadonlyArray<TaskStatus>;
  /** The column the open task was in when it was opened, which keeps its card in view. */
  taskColumn: TaskStatus | null;
}

/**
 * The columns drawn as strips, in board order. Opened columns shrink after the others, the oldest first, so opening
 * one shrinks the next in the order. The last one opened never does, even when that leaves too little room.
 */
export function stripColumns({ count, opened }: Pick<StripState, "count" | "opened">): ReadonlyArray<TaskStatus> {
  const order = [...SHRINK_ORDER.filter((status) => !opened.includes(status)), ...opened.slice(0, -1)];
  const strips = new Set(order.slice(0, count));
  return STATUS_ORDER.filter((status) => strips.has(status));
}

/** The grid's columns: strips keep their width and the rest share what is left. */
export function columnTemplate(strips: ReadonlyArray<TaskStatus>): string {
  return STATUS_ORDER.map((status) =>
    strips.includes(status) ? `${STRIP_WIDTH}px` : `minmax(${COLUMN_MIN_WIDTH}px, 1fr)`,
  ).join(" ");
}

const without = (opened: ReadonlyArray<TaskStatus>, status: TaskStatus) => opened.filter((s) => s !== status);

/** A new width was measured. With room for every column again, what was opened by hand is forgotten. */
export function withStripCount(state: StripState, count: number): StripState {
  if (count === state.count) return state;
  if (count > 0) return { ...state, count };
  return { ...state, count, opened: state.taskColumn ? [state.taskColumn] : [] };
}

export function withColumnOpened(state: StripState, status: TaskStatus): StripState {
  return canShrink(status) ? { ...state, opened: [...without(state.opened, status), status] } : state;
}

/** Folds an opened column again, back into the usual order. */
export function withColumnFolded(state: StripState, status: TaskStatus): StripState {
  return {
    ...state,
    opened: without(state.opened, status),
    taskColumn: state.taskColumn === status ? null : state.taskColumn,
  };
}

/** Whether an opened column would become a strip again if it were folded, rather than there being room for it. */
export function canFold(state: StripState, status: TaskStatus): boolean {
  return state.opened.includes(status) && stripColumns(withColumnFolded(state, status)).includes(status);
}

/**
 * The open task changed. `column` is where its card is, or null when it isn't in one. Its column opens, so the card
 * just clicked isn't put away by the panel it opens; closing the panel puts every column back in the usual order.
 */
export function withOpenTask(state: StripState, taskId: string | null, column: TaskStatus | null): StripState {
  if (taskId === null) return { ...state, opened: [], taskColumn: null };
  const taskColumn = column && canShrink(column) ? column : null;
  // With room for every column nothing is a strip, so there is nothing opened by hand to keep.
  const next = { ...state, opened: state.count > 0 ? state.opened : [], taskColumn };
  return taskColumn ? withColumnOpened(next, taskColumn) : next;
}

/** How far inside a row's end a held card's pointer is put. */
const ROW_END = 16;
/** How much of a row's end stays in sight below the sticky headers: about a card. */
const ROW_SHOWN = 120;

/**
 * How far the board has to scroll down for a row to stay where it was when the strips changed: rows above it hold other
 * cards now, so they are taller or shorter. The row itself may have become too short to reach what was on screen of it.
 * Then its end is kept instead: under the pointer that holds a card over it, or else in sight below `edge`, where the
 * sticky headers end. Never lower than its end was, so a row that didn't get shorter stays exactly where it was.
 */
export function rowShift(
  was: { top: number; height: number },
  now: { top: number; height: number },
  keep: { pointerY: number } | { edge: number },
): number {
  const end = Math.min(was.top + was.height, "pointerY" in keep ? keep.pointerY + ROW_END : keep.edge + ROW_SHOWN);
  const lowest = "pointerY" in keep ? end - now.height : Math.min(keep.edge, end - now.height);
  return now.top - Math.max(was.top, lowest);
}

/**
 * Whether something else has scrolled a box that was left at `at`. One that has less to scroll now is moved back to its
 * new `end` by the browser, which doesn't count.
 */
export function scrolledAway(now: number, at: number, end: number): boolean {
  const clamped = now < at && now >= end - 1;
  return Math.abs(now - at) > 1 && !clamped;
}

/**
 * Whether the board scrolls sideways to keep the column of the task that just opened in view. For a card clicked on the
 * board always, since it was in view until its panel opened; opened from anywhere else, only when the user lets that
 * scroll the board. `clicked` is the task last clicked.
 */
export function keepsColumnInView(
  taskId: string | null,
  { clicked, scrollToTask }: { clicked: string | null; scrollToTask: boolean },
): boolean {
  return taskId !== null && (clicked === taskId || scrollToTask);
}

/** The column a task's card is in, or null for an epic with a band (its header spans columns) or a card not shown. */
export function columnOf(lanes: ReadonlyArray<Lane>, taskId: string): TaskStatus | null {
  for (const lane of lanes) {
    for (const row of laneRows(lane)) {
      for (const status of STATUS_ORDER) if (row.cells[status].some((task) => task.id === taskId)) return status;
    }
    // A finished epic is one card in Done, with its tasks inside.
    if (Object.values(lane.epicChildren).some((children) => children.some((task) => task.id === taskId))) return "done";
  }
  return null;
}

/**
 * The columns a band covers, given the strips. Its header needs a column's width, so a band whose tasks are all in
 * strips reaches on toward In Progress and Review until it covers a column that isn't one.
 */
export function bandPlace(
  { start, end }: { start: number; end: number },
  strips: ReadonlyArray<TaskStatus>,
): { start: number; end: number } {
  const isStrip = (index: number) => strips.includes(STATUS_ORDER[index]!);
  for (let index = start; index <= end; index += 1) if (!isStrip(index)) return { start, end };
  if (end < STATUS_ORDER.indexOf("in_progress")) {
    let to = end + 1;
    while (isStrip(to)) to += 1;
    return { start, end: to };
  }
  let from = start - 1;
  while (isStrip(from)) from -= 1;
  return { start: from, end };
}

/** The mark a strip shows for the tasks in it: an error outranks a warning. */
export function stripAttention(tasks: ReadonlyArray<TaskSummary>): AttentionReason["severity"] | null {
  const reasons = tasks.flatMap((task) => task.attention);
  if (reasons.length === 0) return null;
  return reasons.some((reason) => reason.severity === "error") ? "error" : "warning";
}

/** A strip's name for screen readers: "Done, 66 tasks", and whether something in it needs the user. */
export function stripLabel(column: string, count: number, attention: AttentionReason["severity"] | null): string {
  return `${column}, ${count} ${count === 1 ? "task" : "tasks"}${attention ? ", needs attention" : ""}`;
}
