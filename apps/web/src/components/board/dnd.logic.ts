import type { UniqueIdentifier } from "@dnd-kit/core";
import type { TaskStatus, TaskSummary } from "@repo/contracts";
import { STRIP_WIDTH } from "./columnStrips.logic";
import { findRow, PRIORITY_ROW_ID, replaceRowCells, STATUS_ORDER, type Lane } from "./board.logic";

/** The card as the drop rules see it: where it shows, and where it belongs. */
export interface DropTask {
  id: string;
  rowId: string;
  status: TaskStatus;
  projectId: string;
  /** The epic it is in, whose band it shows in outside the priority lane. */
  epicId: string | null;
}

/**
 * Whether a card may be dropped in a row. Cards stay in their row, except that one from the priority lane may go to
 * its own project's row, or its epic's band, which takes it out of the lane.
 */
export function canDropIn(task: Pick<DropTask, "rowId" | "projectId" | "epicId">, rowId: string): boolean {
  if (rowId === task.rowId) return true;
  return task.rowId === PRIORITY_ROW_ID && (rowId === task.projectId || rowId === task.epicId);
}

/**
 * The row a card dragged out of the priority lane returns to, among the rows the board draws: its epic's band when the
 * lane has one, else its project's loose cards. The board draws it whole while the card is dragged.
 */
export function homeRowId(task: Pick<DropTask, "projectId" | "epicId">, bandIds: ReadonlyArray<string>): string {
  return task.epicId !== null && bandIds.includes(task.epicId) ? task.epicId : task.projectId;
}

/** What a draggable card or a droppable cell carries in its dnd-kit `data`. */
export interface DragData {
  type: "task" | "cell";
  /** The card's row: its epic's band, or its project's loose cards (see Row in board.logic). */
  rowId: string;
  status: TaskStatus;
}

export function readDragData(value: unknown): DragData | null {
  if (typeof value !== "object" || value === null) return null;
  const { type, rowId, status } = value as Record<string, unknown>;
  if ((type !== "task" && type !== "cell") || typeof rowId !== "string" || typeof status !== "string") return null;
  return { type, rowId, status: status as TaskStatus };
}

export const cellKey = (rowId: string, status: TaskStatus) => `${rowId}:${status}`;
export function parseCellKey(key: unknown): { rowId: string; status: TaskStatus } | null {
  if (typeof key !== "string") return null;
  const split = key.lastIndexOf(":");
  const status = key.slice(split + 1);
  if (split <= 0 || !STATUS_ORDER.includes(status as TaskStatus)) return null;
  return { rowId: key.slice(0, split), status: status as TaskStatus };
}
export const cellDroppableId = (rowId: string, status: TaskStatus) => `cell:${rowId}:${status}`;

/** The cell a dragged card hovers, other than its own; `invalid` when it's in another row. */
export interface OverCell {
  rowId: string;
  status: TaskStatus;
  invalid: boolean;
}

/** Where the dragged card shows while it hovers another column of its own row. */
export interface DragPlacement {
  taskId: string;
  rowId: string;
  status: TaskStatus;
  /** Index in the target cell's rendered cards, not counting the dragged card. */
  index: number;
}

export interface PlacementInput {
  task: { id: string; rowId: string; status: TaskStatus };
  target: { rowId: string; status: TaskStatus };
  /** Ids of the hovered cell as rendered, in order. */
  cellTaskIds: ReadonlyArray<string>;
  /** The card under the pointer, or null when hovering the cell itself. */
  overTaskId: string | null;
  /** Whether the dragged card's centre is below the hovered card's centre. */
  placeAfter: boolean;
}

/**
 * Where to open a gap for the dragged card. Null means no preview: the card's own column (sortable
 * handles reordering there) or another row (tasks never change project or epic by dragging).
 * Done is newest-first on the server too, so a card dragged into Done always shows at the top.
 */
export function previewPlacement(input: PlacementInput): DragPlacement | null {
  const { task, target, cellTaskIds, overTaskId, placeAfter } = input;
  if (target.rowId !== task.rowId || target.status === task.status) return null;
  const placement = { taskId: task.id, rowId: target.rowId, status: target.status };
  if (target.status === "done") return { ...placement, index: 0 };
  const others = cellTaskIds.filter((id) => id !== task.id);
  const overIndex = overTaskId === null ? -1 : others.indexOf(overTaskId);
  return { ...placement, index: overIndex < 0 ? others.length : overIndex + (placeAfter ? 1 : 0) };
}

export const samePlacement = (a: DragPlacement | null, b: DragPlacement | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.taskId === b.taskId &&
    a.rowId === b.rowId &&
    a.status === b.status &&
    a.index === b.index);

/**
 * The lanes as shown mid-drag, and right after a drop until the cache has the move: the dragged
 * card moved into its placement. Only the lane, the row and the cells involved are new objects, so
 * every other memoized lane, band and cell skips rendering.
 */
export function previewMove(lanes: ReadonlyArray<Lane>, placement: DragPlacement | null): ReadonlyArray<Lane> {
  if (!placement) return lanes;
  const row = findRow(lanes, placement.rowId);
  if (!row) return lanes;
  const from = STATUS_ORDER.find((status) => row.cells[status].some((t) => t.id === placement.taskId));
  if (!from) return lanes;
  const source = row.cells[from];
  const task = source.find((t) => t.id === placement.taskId)!;
  const rest = (from === placement.status ? source : row.cells[placement.status]).filter((t) => t !== task);
  const index = Math.min(placement.index, rest.length);
  if (from === placement.status && source[index] === task) return lanes;
  const cells: Record<TaskStatus, ReadonlyArray<TaskSummary>> = { ...row.cells };
  cells[from] = source.filter((t) => t !== task);
  cells[placement.status] = [...rest.slice(0, index), task, ...rest.slice(index)];
  return replaceRowCells(lanes, row.id, cells);
}

/**
 * Where a dropped card ends up once the move lands: its slot among the target cell's other
 * rendered cards. Held as the placement until the cache has the move, which arrives a tick later.
 */
export function placementAfterDrop(
  task: { id: string; rowId: string },
  cellTaskIds: ReadonlyArray<string>,
  move: Extract<DropResult, { kind: "move" }>,
): DragPlacement {
  const others = cellTaskIds.filter((id) => id !== task.id);
  const after = move.afterId === undefined ? -1 : others.indexOf(move.afterId);
  const before = move.beforeId === undefined ? -1 : others.indexOf(move.beforeId);
  const index = move.status === "done" ? 0 : after >= 0 ? after + 1 : before >= 0 ? before : others.length;
  return { taskId: task.id, rowId: task.rowId, status: move.status, index };
}

export type DropResult =
  | { kind: "invalid" }
  /** `clearPriority`: the card left the priority lane for its project, so it stops being priority even if it stays put. */
  | { kind: "noop"; clearPriority?: true }
  | { kind: "move"; status: TaskStatus; beforeId?: string; afterId?: string; clearPriority?: true };

export interface DropInput {
  task: DropTask;
  target: { rowId: string; status: TaskStatus };
  /**
   * Ids of the target cell as the user saw them at the drop, in order: the drag preview, so a card
   * brought in from another column is already in it. Leave out cards that can't anchor a move.
   */
  cellTaskIds: ReadonlyArray<string>;
  /** The card under the pointer, or null when dropped on the cell itself. */
  overTaskId: string | null;
  /** Dropped on a column shrunk to a strip, with `cellTaskIds` from `onTop`. */
  ontoStrip?: boolean;
}

/**
 * Turns a drop into a move request. Tasks never change row (project or epic) by dragging. The card takes the
 * hovered card's slot (sortable semantics) in the order the user saw, or stays where the preview
 * put it when dropped on the cell. Done is ordered by completion time, so a card moved there needs
 * no neighbours and reordering inside Done does nothing.
 *
 * The priority lane mixes projects, and positions only mean something inside one, so a card there changes column
 * without a place in it, except on a strip: on top there means before its own project's cards. Dropped on its own
 * project it is placed there like any card, and stops being priority.
 */
export function computeDrop(input: DropInput): DropResult {
  const { task, target, cellTaskIds, overTaskId, ontoStrip } = input;
  if (!canDropIn(task, target.rowId)) return { kind: "invalid" };
  if (task.rowId === PRIORITY_ROW_ID) {
    if (target.rowId === PRIORITY_ROW_ID) {
      if (target.status === task.status) return { kind: "noop" };
      const onTop = ontoStrip && target.status !== "done" ? neighbours(target.status, cellTaskIds, 0) : null;
      return onTop ?? { kind: "move", status: target.status };
    }
    const placed = computeDrop({ task: { ...task, rowId: target.rowId }, target, cellTaskIds, overTaskId });
    return placed.kind === "invalid" ? placed : { ...placed, clearPriority: true };
  }

  const ordered = cellTaskIds.includes(task.id) ? [...cellTaskIds] : [...cellTaskIds, task.id];
  const from = ordered.indexOf(task.id);
  const overIndex = overTaskId === null || overTaskId === task.id ? -1 : ordered.indexOf(overTaskId);
  const to = overIndex < 0 ? from : overIndex;
  ordered.splice(from, 1);
  ordered.splice(to, 0, task.id);

  if (target.status === task.status) {
    if (task.status === "done" || to === from) return { kind: "noop" };
    return neighbours(target.status, ordered, to) ?? { kind: "noop" };
  }
  if (target.status === "done") return { kind: "move", status: "done" };
  return neighbours(target.status, ordered, to) ?? { kind: "move", status: target.status };
}

function neighbours(status: TaskStatus, ordered: ReadonlyArray<string>, index: number): DropResult | null {
  const afterId = ordered[index - 1];
  if (afterId !== undefined) return { kind: "move", status, afterId };
  const beforeId = ordered[index + 1];
  if (beforeId !== undefined) return { kind: "move", status, beforeId };
  return null;
}

/**
 * Whether a move leaves the card past the first `previewCount` cards of its new cell, where a
 * collapsed cell would hide it. `fullCellTaskIds` is the whole cell in order, not just the rendered
 * cards. Done orders by completion time, so a card moved there always lands first.
 */
export function landsPastPreview(
  result: DropResult,
  taskId: string,
  fullCellTaskIds: ReadonlyArray<string>,
  previewCount: number,
): boolean {
  if (result.kind !== "move" || result.status === "done") return false;
  const others = fullCellTaskIds.filter((id) => id !== taskId);
  const index = result.afterId
    ? others.indexOf(result.afterId) + 1
    : result.beforeId
      ? others.indexOf(result.beforeId)
      : 0;
  return index >= previewCount;
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Droppables are measured without regard to stacking, so once a stuck priority lane is drawn over the board the
 * project lanes' cards and cells scrolled under it still count where the lane covers them, and a priority cell
 * scrolled inside the lane still counts where it is clipped. With the pointer on the lane only priority droppables
 * count, off it only the others.
 */
const onStuckLane = (pointer: { x: number; y: number }, lane: Rect) =>
  pointer.x >= lane.left && pointer.x <= lane.right && pointer.y >= lane.top && pointer.y <= lane.bottom;

type RowData = { data?: { current?: unknown } };

const keepsAroundStuckLane = (container: RowData | undefined, onLane: boolean) =>
  (readDragData(container?.data?.current)?.rowId === PRIORITY_ROW_ID) === onLane;

/** The pointer hits that count with a stuck lane over the board. Without one (`lane` null) every hit stays. */
export function hitsAroundStuckLane<T extends { data?: { droppableContainer?: RowData } }>(
  hits: T[],
  pointer: { x: number; y: number } | null,
  lane: Rect | null,
): T[] {
  if (!lane || !pointer) return hits;
  const onLane = onStuckLane(pointer, lane);
  return hits.filter((hit) => keepsAroundStuckLane(hit.data?.droppableContainer, onLane));
}

/** The droppables that count for the nearest-corner fallback, by the same rule as the pointer hits. */
export function containersAroundStuckLane<T extends RowData>(
  containers: T[],
  pointer: { x: number; y: number } | null,
  lane: Rect | null,
): T[] {
  if (!lane || !pointer) return containers;
  const onLane = onStuckLane(pointer, lane);
  return containers.filter((container) => keepsAroundStuckLane(container, onLane));
}

/** What a drop in a sorted column (see columnSort.logic) does instead of what computeDrop asked for. */
export interface SortedDrop {
  result: DropResult;
  /** The card was reordered inside its own sorted cell: the column goes back to Manual so the order it made shows. */
  resetToManual: boolean;
}

/**
 * Adjusts a drop for a column in a sort other than its default. Its cards are in the sort's order, not by position,
 * so the slot a card is dropped in says nothing about where it belongs among positions:
 *
 * - Reordered inside its own cell, the user wants that order, which only Manual can show. The column switches back to
 *   Manual and the move keeps the neighbours it was dropped between.
 * - Brought in from another column, it lands in its sorted place whatever slot it was dropped on, so the move drops
 *   the neighbours and the server puts it at the end of the lane.
 *
 * `sameCell` is whether the card was in the target cell before the drag. Unsorted columns and anything but a move
 * pass through.
 */
export function sortedDrop(result: DropResult, sorted: boolean, sameCell: boolean): SortedDrop {
  if (!sorted || result.kind !== "move") return { result, resetToManual: false };
  if (sameCell) return { result, resetToManual: true };
  const { beforeId: _before, afterId: _after, ...rest } = result;
  return { result: rest, resetToManual: false };
}

/**
 * Where a card brought into a sorted cell shows once the move lands: its place in the sort among the cell's other
 * cards. The server stamps the move's time on it, so it counts as just updated and just finished.
 */
export function sortedLandingIndex(
  cell: ReadonlyArray<TaskSummary>,
  task: TaskSummary,
  status: TaskStatus,
  compare: (a: TaskSummary, b: TaskSummary) => number,
  now: string,
): number {
  const moved = { ...task, status, updatedAt: now, statusChangedAt: now };
  const others = cell.filter((t) => t.id !== task.id);
  const index = others.findIndex((other) => compare(moved, other) < 0);
  return index < 0 ? others.length : index;
}

/**
 * The measured droppables a drag can reach. The cards of a column shrunk to a strip stay mounted but aren't drawn, so
 * they measure as nothing at the window's corner, where the nearest-corner fallback would find them.
 */
export function drawnRects<R extends { width: number; height: number }>(
  rects: ReadonlyMap<UniqueIdentifier, R>,
): Map<UniqueIdentifier, R> {
  return new Map([...rects].filter(([, rect]) => rect.width > 0 && rect.height > 0));
}

/** Whether a cell of this width is drawn as a strip. A pixel over, for rounding under browser zoom. */
export const isStripWidth = (width: number) => width > 0 && width <= STRIP_WIDTH + 1;

/**
 * The strip a keyboard drag was just stepped onto: the card's top left corner is put on the strip's. A strip is so much
 * narrower than the card that its corners are no nearer than the next column's, so nearest corners can't tell.
 */
export function stripUnderCard<T extends { id: UniqueIdentifier }>(
  containers: ReadonlyArray<T>,
  rects: ReadonlyMap<UniqueIdentifier, Rect & { width: number }>,
  card: { left: number; top: number },
): T | null {
  const near = (container: T) => {
    const rect = rects.get(container.id);
    return (
      rect !== undefined &&
      isStripWidth(rect.width) &&
      Math.abs(rect.left - card.left) <= 2 &&
      card.top >= rect.top - 2 &&
      card.top < rect.bottom
    );
  };
  return containers.find(near) ?? null;
}

/**
 * A cell's cards with the dropped one first: a drop on a strip shows no slots to choose from, so it goes on top. In the
 * priority lane that is on top of its own project's cards, the only ones it has an order with.
 */
export const onTop = (
  task: Pick<DropTask, "id" | "projectId">,
  cell: ReadonlyArray<{ id: string; projectId: string }>,
): string[] => [task.id, ...cell.filter((t) => t.id !== task.id && t.projectId === task.projectId).map((t) => t.id)];
