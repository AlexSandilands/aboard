import type { MouseEvent } from "react";
import { isMobileNow } from "~/hooks/useMediaQuery";
import { useBoardPick } from "~/state/ui";
import { pickMode } from "./boardSelection.logic";

/** Marks what can be picked. An epic and the tasks in its Done card carry `data-task-card` too, but not this. */
export const PICKABLE = "[data-pickable]";

/**
 * The cards a range from this one can take in, in the order they are on screen, and the open task when it is one of
 * them. In the list they are its rows, across the sections that aren't folded; on a phone those of the page. On the board
 * they are the cards of one column in one lane, its epics' bands included. Read from the page when it is needed, so no
 * row has to know its neighbours.
 */
export function shownAround(card: Element): { ids: string[]; openId: string | null } {
  const cell = card.closest<HTMLElement>("[data-board-cell]");
  const lane = cell?.closest("[id^='lane-']");
  const cards =
    cell && lane
      ? lane.querySelectorAll<HTMLElement>(`[data-board-cell="${cell.dataset.boardCell}"] ${PICKABLE}`)
      : (card.closest("[role=tabpanel], [data-board-scroll]")?.querySelectorAll<HTMLElement>(PICKABLE) ?? []);
  const shown = [...cards];
  return {
    ids: shown.map((c) => c.dataset.taskCard!),
    openId: shown.find((c) => c.getAttribute("aria-current") === "true")?.dataset.taskCard ?? null,
  };
}

/** Once something is picked, a tap picks too: a finger has no keys to hold. */
function isPickingTap(event: MouseEvent): boolean {
  if (useBoardPick.getState().picked.length === 0) return false;
  return isMobileNow() || (event.nativeEvent as globalThis.PointerEvent).pointerType === "touch";
}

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
