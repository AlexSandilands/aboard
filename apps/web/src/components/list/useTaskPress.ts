import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { useBoardContext } from "~/components/board/BoardContext";
import { isPickClick, isWindowPress } from "~/components/board/boardSelection.logic";
import { usePrefetchTaskDetail } from "~/state/queries";
import { useBoardPick } from "~/state/ui";

/**
 * How a row or a card opens its task, as the board's cards do: a click opens the panel, a double-click or Alt+click the
 * window, and Ctrl/⌘-click picks the task instead. The handlers go on the whole row; the title in it is a button, whose
 * Enter arrives here as a click, so the keyboard and screen readers have one plain control.
 */
export function useTaskPress(taskId: string) {
  const { openTask } = useBoardContext();
  const prefetchDetail = usePrefetchTaskDetail();
  return {
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (isPickClick(event)) {
        event.preventDefault();
        useBoardPick.getState().togglePicked(taskId);
        return;
      }
      useBoardPick.getState().clearPicked();
      // A key's click counts no presses.
      openTask(taskId, event.detail === 0 ? undefined : event);
    },
    // Browsers make no click of Ctrl+Enter.
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Enter" || !isPickClick(event) || !(event.target as Element).closest("[data-row-title]"))
        return;
      event.preventDefault();
      useBoardPick.getState().togglePicked(taskId);
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!isPickClick(event)) prefetchDetail(taskId);
    },
    // A double-click would select the row's text.
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      if (isWindowPress(event)) event.preventDefault();
    },
  };
}
