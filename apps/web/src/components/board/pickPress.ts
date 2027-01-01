import type { MouseEvent } from "react";
import { isCoarsePointerNow } from "~/hooks/useMediaQuery";
import { useBoardPick } from "~/state/ui";
import { isTap, pickMode, sameProject } from "./boardSelection.logic";

/** Marks what can be picked. An epic and the tasks in its Done card carry `data-task-card` too, but not this. */
export const PICKABLE = "[data-pickable]";

/**
 * The cards a range from this one can take in, in the order they are on screen, and the open task when it is one of
 * them. In the list they are its rows, across the sections that aren't folded; on a phone those of the page. On the board
 * they are the cards of one project in one column of one lane, its epics' bands included. Read from the page when it is needed, so no
 * row has to know its neighbours.
 */
export function shownAround(card: Element): { ids: string[]; openId: string | null } {
  const cell = card.closest<HTMLElement>("[data-board-cell]");
  const lane = cell?.closest("[id^='lane-']");
  const cards =
    cell && lane
      ? lane.querySelectorAll<HTMLElement>(`[data-board-cell="${cell.dataset.boardCell}"] ${PICKABLE}`)
      : (card.closest("[role=tabpanel], [data-board-scroll]")?.querySelectorAll<HTMLElement>(PICKABLE) ?? []);
  const all = Array.from(cards, (c) => ({
    id: c.dataset.taskCard!,
    projectId: c.dataset.projectId,
    open: c.getAttribute("aria-current") === "true",
  }));
  const own = card.closest<HTMLElement>(PICKABLE)?.dataset.taskCard;
  const shown = cell && own ? sameProject(all, own) : all;
  return { ids: shown.map((c) => c.id), openId: all.find((c) => c.open && shown.includes(c))?.id ?? null };
}

/** Whether a click is a finger's, also in a browser whose clicks don't say so (`isTap`). */
export function isTapClick(event: Pick<MouseEvent, "nativeEvent">): boolean {
  const { pointerType, detail } = event.nativeEvent as globalThis.PointerEvent;
  return isTap({ pointerType, detail }, isCoarsePointerNow());
}

/** Once something is picked, a tap picks too: a finger has no keys to hold. */
const isPickingTap = (event: MouseEvent): boolean => useBoardPick.getState().picked.length > 0 && isTapClick(event);

/** Picks the card when the click is one that picks; false leaves the click to open it. */
export function pickOnClick(event: MouseEvent<HTMLElement>, taskId: string): boolean {
  const mode = pickMode(event) ?? (isPickingTap(event) ? "toggle" : null);
  if (mode === null) return false;
  event.preventDefault();
  if (mode === "toggle") {
    useBoardPick.getState().togglePicked(taskId);
    return true;
  }
  const { ids, openId } = shownAround(event.currentTarget);
  useBoardPick.getState().pickRange(ids, taskId, { from: openId, add: mode === "add-range" });
  return true;
}

/** A click on a card's own tick box: it adds or removes the card, or with Shift adds the range up to it. */
export function pickOnBox(event: MouseEvent<HTMLElement>, taskId: string) {
  const pick = useBoardPick.getState();
  if (!event.shiftKey) return pick.togglePicked(taskId);
  const { ids, openId } = shownAround(event.currentTarget);
  pick.pickRange(ids, taskId, { from: openId, add: true });
}
