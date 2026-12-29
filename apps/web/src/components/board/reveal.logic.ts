import type { Project, TaskStatus } from "@repo/contracts";
import { laneRows, STATUS_ORDER, visibleCellTasks, type Lane } from "./board.logic";
import { cellKey } from "./dnd.logic";

/** How long a reveal request waits for the board to show its card before it is dropped. */
export const REVEAL_EXPIRY_MS = 5000;

/** What the board does next to bring a task into view. */
export type RevealStep =
  /** The card isn't on the board (a filter hides it, or it is archived): the panel opens and nothing moves. */
  | { kind: "hidden" }
  /** The task's lane is folded to its header. */
  | { kind: "expand-lane"; project: Project }
  /** The task sits in an epic band folded to its header. */
  | { kind: "expand-band"; epicId: string }
  /** The card is shown: scroll to it. */
  | { kind: "show" };

/**
 * The next step for revealing a task, given the lanes as filtered. A card in a collapsed column needs no step of its
 * own: the open task is always kept in view there. The epic's own header stays when its band is folded.
 */
export function revealStep(
  lanes: ReadonlyArray<Lane>,
  taskId: string,
  collapsedEpics: Readonly<Record<string, true>>,
): RevealStep {
  for (const lane of lanes) {
    if (lane.priority) {
      if (STATUS_ORDER.some((status) => lane.cells[status].some((task) => task.id === taskId))) return { kind: "show" };
      continue;
    }
    for (const band of lane.bands) {
      const inBand = band.id === taskId || STATUS_ORDER.some((s) => band.cells[s].some((task) => task.id === taskId));
      if (!inBand) continue;
      if (lane.project.collapsed) return { kind: "expand-lane", project: lane.project };
      return band.id !== taskId && collapsedEpics[band.id]
        ? { kind: "expand-band", epicId: band.id }
        : { kind: "show" };
    }
    const inLoose =
      STATUS_ORDER.some((status) => lane.cells[status].some((task) => task.id === taskId)) ||
      Object.values(lane.epicChildren).some((children) => children.some((task) => task.id === taskId));
    if (inLoose) return lane.project.collapsed ? { kind: "expand-lane", project: lane.project } : { kind: "show" };
  }
  return { kind: "hidden" };
}

/**
 * The collapsed cell that shows the task only while it is open, or null. A finished epic's task is in its epic's card.
 */
function cellHiding(
  lanes: ReadonlyArray<Lane>,
  taskId: string,
  isCollapsed: (rowId: string, status: TaskStatus) => boolean,
): { rowId: string; status: TaskStatus } | null {
  for (const lane of lanes) {
    const epicId = Object.keys(lane.epicChildren).find((id) => lane.epicChildren[id]!.some((t) => t.id === taskId));
    const cardId = epicId ?? taskId;
    for (const row of laneRows(lane))
      for (const status of STATUS_ORDER) {
        const cell = row.cells[status];
        if (!cell.some((task) => task.id === cardId)) continue;
        const { visible } = visibleCellTasks(cell, isCollapsed(row.id, status), []);
        return visible.some((task) => task.id === cardId) ? null : { rowId: row.id, status };
      }
  }
  return null;
}

/**
 * Why an explicit jump found no card. `number` is the task's number when it is in the board snapshot: its card is
 * then on the board unless the filters hide it. Otherwise the task may be archived (shown only by Show archived) or
 * not loaded yet, so the message doesn't claim which.
 */
export function revealHiddenMessage(number: number | undefined): string {
  return number === undefined
    ? "This task isn't on the board. Archived tasks only show when Show archived is on."
    : `The filters hide #${number}.`;
}

export interface Box {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface ScrollPosition {
  top: number;
  left: number;
}

function alignAxis(viewStart: number, viewEnd: number, cardStart: number, cardEnd: number, scroll: number): number {
  if (cardStart >= viewStart && cardEnd <= viewEnd) return scroll;
  // A card taller than the view starts at its edge, so its beginning isn't the part that is cut off.
  if (cardEnd - cardStart >= viewEnd - viewStart) return scroll + (cardStart - viewStart);
  return scroll + (cardStart + cardEnd) / 2 - (viewStart + viewEnd) / 2;
}

/**
 * Where to scroll the board so a card is in view: the card is centred on each axis it isn't fully visible on and
 * left alone on the other. `view` is the part of the scroll box the card can be seen in (below the sticky column
 * header), `card` its box; both in viewport coordinates, `scroll` the box's current position. Null when it is already
 * in view.
 */
export function revealScrollTarget(view: Box, card: Box, scroll: ScrollPosition): ScrollPosition | null {
  const top = alignAxis(view.top, view.bottom, card.top, card.bottom, scroll.top);
  const left = alignAxis(view.left, view.right, card.left, card.right, scroll.left);
  return top === scroll.top && left === scroll.left ? null : { top, left };
}

/**
 * How far down the scroll box a card can be seen from, in viewport coordinates: below the sticky column header, and
 * below the pinned priority lane too when it is there (`laneBottom`, null when the lane isn't pinned or the card is in
 * it). The lane sits over the project lanes, so a card scrolled under it counts as hidden.
 */
export function visibleFrom(boxTop: number, headerHeight: number, laneBottom: number | null): number {
  return Math.max(boxTop + headerHeight, laneBottom ?? 0);
}

/**
 * Where to scroll the board so a project's lane starts at the first line that can be seen: under the column header, and
 * under the pinned priority lane, which stays over the lanes wherever the board is scrolled. That lane folds up to
 * `pinnedMaxHeight` as the board scrolls, so a taller one counts as already folded: under its full height the lane
 * could be out of view. Null when it is there, or as near as the board scrolls.
 */
export function laneScrollTop(at: {
  laneTop: number;
  headerBottom: number;
  /** Null when no lane is pinned. */
  pinnedBottom: number | null;
  pinnedMaxHeight: number;
  scrollTop: number;
  maxScrollTop: number;
}): number | null {
  const covered = Math.min(at.pinnedBottom ?? 0, at.headerBottom + at.pinnedMaxHeight);
  const wanted = at.scrollTop + at.laneTop - Math.max(at.headerBottom, covered);
  const top = Math.min(Math.max(wanted, 0), at.maxScrollTop);
  return Math.abs(top - at.scrollTop) < 1 ? null : top;
}

const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"]);

/**
 * Whether a key press is the user taking over from a scroll. A modifier isn't, nor a key held since before: Windows
 * repeats a held Alt, which would end the jump its own Alt+click started.
 */
export function keyTakesOver({ key, repeat }: { key: string; repeat: boolean }): boolean {
  return !repeat && !MODIFIER_KEYS.has(key);
}

/** How many frames in a row nothing may have moved before an instant reveal has landed. */
export const SETTLE_FRAMES = 3;
/** Longest an instant reveal keeps aiming at a card that won't keep still. */
export const SETTLE_MAX_MS = 1000;
/** Shortest it keeps aiming with a pinned priority lane, which changes height once it notices it has stuck. */
export const SETTLE_PINNED_MS = 150;

/** Where an instant reveal is on one frame, after aiming: the box's scroll and the card's corner in the viewport. */
export interface SettlePosition {
  scroll: ScrollPosition;
  card: ScrollPosition;
}

/** The last frame's position, and how many frames in a row have matched the one before. */
export interface SettleProgress {
  at: SettlePosition | null;
  still: number;
}

/** Under a pixel apart: the browser rounds scroll positions, so an aim can be a fraction off every time. */
const samePlace = (a: ScrollPosition, b: ScrollPosition): boolean =>
  Math.abs(a.top - b.top) < 1 && Math.abs(a.left - b.left) < 1;

/**
 * Takes in one frame of an instant reveal and says whether it is over: the card and the scroll have kept still, or
 * time is up. `elapsed` is the milliseconds since the first aim, `pinned` whether the priority lane is pinned.
 */
export function settleReveal(
  previous: SettleProgress,
  at: SettlePosition,
  { elapsed, pinned }: { elapsed: number; pinned: boolean },
): SettleProgress & { done: boolean } {
  const kept = previous.at && samePlace(previous.at.scroll, at.scroll) && samePlace(previous.at.card, at.card);
  const still = kept ? previous.still + 1 : 0;
  const settled = still >= SETTLE_FRAMES && (!pinned || elapsed >= SETTLE_PINNED_MS);
  return { at, still, done: settled || elapsed >= SETTLE_MAX_MS };
}

/** What the board does with an open reveal request on this pass. */
export type RevealAction =
  /** Nothing yet: the task isn't the open one, or its card isn't drawn; the next change tries again. */
  | { kind: "wait" }
  /** The request is finished without a scroll: it expired, or the card isn't on the board (a filter, or archived). */
  | { kind: "drop"; reason: "expired" | "hidden" }
  | { kind: "expand-lane"; project: Project }
  | { kind: "expand-band"; epicId: string }
  | { kind: "expand-cell"; rowId: string; status: TaskStatus }
  | { kind: "scroll" };

/** What the board has done for the open reveal request: the lanes, bands and cells it already expanded. */
export interface RevealProgress {
  nonce: number;
  expanded: Set<string>;
}

/** The progress for a request: the previous one while it is the same request, a fresh one for a new nonce. */
export function revealProgressFor(previous: RevealProgress | null, nonce: number): RevealProgress {
  return previous?.nonce === nonce ? previous : { nonce, expanded: new Set() };
}

/**
 * The next action for a reveal request. `expanded` holds the lanes, bands and cells (`cellKey`) already expanded for it,
 * so a refused update can't loop; the caller adds to it when it acts. `cardDrawn` is whether the card is in the DOM.
 * `taskCloses` is a jump on a phone, which closes the task to show its card: nothing keeps the card in a collapsed cell
 * then, so the cell is expanded.
 */
export function advanceReveal(input: {
  taskId: string;
  /** Milliseconds since the request was made. */
  age: number;
  lanes: ReadonlyArray<Lane>;
  collapsedEpics: Readonly<Record<string, true>>;
  expanded: ReadonlySet<string>;
  selectedTaskId: string | null;
  taskCloses: boolean;
  isCollapsed: (rowId: string, status: TaskStatus) => boolean;
  cardDrawn: () => boolean;
}): RevealAction {
  if (input.age > REVEAL_EXPIRY_MS) return { kind: "drop", reason: "expired" };
  const step = revealStep(input.lanes, input.taskId, input.collapsedEpics);
  if (step.kind === "hidden") return { kind: "drop", reason: "hidden" };
  if (step.kind === "expand-lane") {
    return input.expanded.has(step.project.id) ? { kind: "wait" } : step;
  }
  if (step.kind === "expand-band") return input.expanded.has(step.epicId) ? { kind: "wait" } : step;
  if (input.taskCloses) {
    const cell = cellHiding(input.lanes, input.taskId, input.isCollapsed);
    if (cell && !input.expanded.has(cellKey(cell.rowId, cell.status))) return { kind: "expand-cell", ...cell };
    return !cell && input.cardDrawn() ? { kind: "scroll" } : { kind: "wait" };
  }
  // The open task keeps its card in a collapsed column, so wait until it is the open one.
  if (input.selectedTaskId !== input.taskId || !input.cardDrawn()) return { kind: "wait" };
  return { kind: "scroll" };
}
