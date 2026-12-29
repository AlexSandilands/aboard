import { planTaskProblem, type TaskSummary } from "@repo/contracts";

// Picking several cards: Ctrl/⌘-click toggles any card, Shift+click picks every one from the last picked to this one, a
// plain click or Esc clears the pick. The pick is what the bar and the card menu's bulk actions apply to and what the
// planning picker starts with ticked, where only the cards a planning session can take count (see planTaskProblem).
// See docs/features/bulk-select.md.

interface PickKeys {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * How a click picks the card instead of opening it, or null when it opens it: Ctrl (⌘ on a Mac) toggles the card, Shift
 * picks the range up to it, and both together add that range to the pick.
 */
export type PickMode = "toggle" | "range" | "add-range";

export function pickMode(event: PickKeys): PickMode | null {
  const one = event.ctrlKey || event.metaKey;
  if (event.shiftKey) return one ? "add-range" : "range";
  return one ? "toggle" : null;
}

/** Whether a click picks instead of opening. */
export const isPickClick = (event: PickKeys): boolean => pickMode(event) !== null;

/**
 * How a click opens a card (and an epic's header, its card or a task row in it), when it isn't a pick:
 * - `open`: a plain click (or Enter, whose click has no count) opens the docked panel at once.
 * - `window`: Alt+click opens the task window in one step. Not Shift: Shift+click picks a range.
 * - `expand`: the second click of a double-click expands the task the first click opened. The board narrows as the
 *   panel slides in, so that click can land on another card: it must not open that one.
 * - `none`: a third click and beyond.
 * Read from the click's count (`detail`), not a `dblclick`, so single clicks get no added delay.
 */
export type CardOpen = "open" | "window" | "expand" | "none";

export function cardClickOpens(event?: { altKey: boolean; detail: number }): CardOpen {
  if (!event) return "open";
  if (event.altKey) return event.detail > 1 ? "none" : "window";
  if (event.detail === 2) return "expand";
  return event.detail > 2 ? "none" : "open";
}

/**
 * Whether a press should keep the browser's default away: the second press of a double-click (and more) would select
 * the card's text, and an Alt press opens the window rather than starting a drag.
 */
export const isWindowPress = (event: { altKey: boolean; detail: number }): boolean => event.altKey || event.detail > 1;

/** Whether a planning session can take the task: the cards the lane's planning button and the picker count. */
export const isPlannable = (task: TaskSummary): boolean => planTaskProblem(task) === null;

/**
 * Whether a click is a finger's (or a pen's on a touch screen), which has no keys to hold: once something is picked, it
 * picks too. A mouse and a key open the task at every width. Safari long gave a click no `pointerType`, so then the device
 * decides; a key's click counts no presses.
 */
export const isTap = (click: { pointerType?: string; detail: number }, coarsePointer: boolean): boolean =>
  click.pointerType === "touch" || (click.pointerType !== "mouse" && click.detail > 0 && coarsePointer);

/** The picked cards, and the one the next range counts from: the last one picked by itself. */
export interface Picked {
  picked: string[];
  anchor: string | null;
}

/** With some taken out, a range counts from the same card if that is still picked, else from the last one that is. */
function withoutPicked({ picked, anchor }: Picked, ids: readonly string[]): Picked {
  const these = new Set(ids);
  const left = picked.filter((id) => !these.has(id));
  return { picked: left, anchor: anchor !== null && left.includes(anchor) ? anchor : (left.at(-1) ?? null) };
}

/** The pick with `id` added, or taken out when it was there. */
export const togglePicked = (pick: Picked, id: string): Picked =>
  pick.picked.includes(id) ? withoutPicked(pick, [id]) : { picked: [...pick.picked, id], anchor: id };

/**
 * The pick after a range up to `id`, with `shown` the cards it can take in, in the order they are on screen. `from` is
 * where the range starts while nothing is picked: the open task, or none. A start that isn't among `shown` (in a folded
 * section, or in another column of the board) makes no range, so just the card is picked. The start stays, so the next
 * range grows or shrinks from the same card.
 */
export function pickRange(
  { picked, anchor }: Picked,
  shown: readonly string[],
  id: string,
  { from = null, add = false }: { from?: string | null; add?: boolean } = {},
): Picked {
  const wanted = picked.length > 0 ? anchor : from;
  const start = wanted === null ? -1 : shown.indexOf(wanted);
  const end = shown.indexOf(id);
  const found = start >= 0 && end >= 0;
  const range = found ? shown.slice(Math.min(start, end), Math.max(start, end) + 1) : [id];
  return { picked: add ? [...new Set([...picked, ...range])] : range, anchor: found ? wanted : id };
}

/** The pick with all of `ids` added, or taken out. A range after adding a section counts from its first task. */
export const setPicked = (pick: Picked, ids: readonly string[], on: boolean): Picked =>
  on ? { picked: [...new Set([...pick.picked, ...ids])], anchor: ids[0] ?? pick.anchor } : withoutPicked(pick, ids);

/** A change that took tasks out of the pick: the pick before it, the tasks it took, and the ones the server refused. */
export interface TakenFromPick {
  before: Picked;
  taken: readonly string[];
  refused: readonly string[];
}

/**
 * The pick with the refused tasks back in it. A pick left alone since is again as it was, without the tasks that did go. One
 * made since stays, and a range still counts from its anchor.
 */
export function returnPicked(pick: Picked, { before, taken, refused }: TakenFromPick): Picked {
  const left = withoutPicked(before, taken);
  const same = pick.anchor === left.anchor && pick.picked.join() === left.picked.join();
  if (same)
    return withoutPicked(
      before,
      taken.filter((id) => !refused.includes(id)),
    );
  const back = withoutPicked(
    before,
    before.picked.filter((id) => !refused.includes(id)),
  );
  return { picked: [...new Set([...pick.picked, ...back.picked])], anchor: pick.anchor ?? back.anchor };
}

/** A card a range may take in: its task and that task's project. */
export interface ShownCard {
  id: string;
  projectId: string | undefined;
}

/** The cards of the board's column a range up to `id` can take in: those of its project, as the priority lane mixes them. */
export function sameProject(cards: readonly ShownCard[], id: string): ShownCard[] {
  const projectId = cards.find((card) => card.id === id)?.projectId;
  return cards.filter((card) => card.projectId === projectId);
}

/** How many of a section's tasks are picked, for its box: none, some or all of them. */
export type PickedShare = "none" | "some" | "all";

export function pickedShare(picked: readonly string[], ids: readonly string[]): PickedShare {
  const these = new Set(picked);
  const count = ids.filter((id) => these.has(id)).length;
  return count === 0 ? "none" : count === ids.length ? "all" : "some";
}

/** The project's tasks a planning session can take, in number order: what the planning picker lists. */
export const plannableTasks = (tasks: readonly TaskSummary[], projectId: string): TaskSummary[] =>
  tasks.filter((t) => t.projectId === projectId && isPlannable(t)).sort((a, b) => a.number - b.number);

/** The picked ids among `plannable`, in their order: what the picker starts with ticked. */
export const pickedAmong = (picked: readonly string[], plannable: readonly TaskSummary[]): string[] =>
  plannable.filter((t) => picked.includes(t.id)).map((t) => t.id);
