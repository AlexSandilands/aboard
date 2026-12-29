import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { useBoardContext } from "~/components/board/BoardContext";
import { isPickClick, isWindowPress } from "~/components/board/boardSelection.logic";
import { pickOnClick } from "~/components/board/pickPress";
import { usePrefetchTaskDetail } from "~/state/queries";
import { useBoardPick } from "~/state/ui";

const isSpace = (event: KeyboardEvent) => event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey;
const onTitle = (event: KeyboardEvent) => (event.target as Element).closest("[data-row-title]") !== null;

/**
 * How a row or a card opens its task, as the board's cards do: a click opens the panel, a double-click or Alt+click the
 * window, and with Ctrl/⌘ or Shift it picks tasks instead. The handlers go on the whole row; the title in it is a button, whose
 * Enter arrives here as a click, so the keyboard and screen readers have one plain control.
 */
export function useTaskPress(taskId: string) {
  const { openTask } = useBoardContext();
  const prefetchDetail = usePrefetchTaskDetail();
  return {
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (pickOnClick(event, taskId)) return;
      useBoardPick.getState().clearPicked();
      // A key's click counts no presses.
      openTask(taskId, event.detail === 0 ? undefined : event);
    },
    // On the title, Space picks, and so does Ctrl+Enter, of which browsers make no click.
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const picks = isSpace(event) || (event.key === "Enter" && (event.ctrlKey || event.metaKey));
      if (!picks || !onTitle(event)) return;
      event.preventDefault();
      if (!event.repeat) useBoardPick.getState().togglePicked(taskId);
    },
    // Firefox clicks a button as Space is let go, whatever its press did.
    onKeyUp: (event: KeyboardEvent<HTMLElement>) => {
      if (isSpace(event) && onTitle(event)) event.preventDefault();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!isPickClick(event)) prefetchDetail(taskId);
    },
    // A double-click would select the row's text, and Shift+click all of it up to here.
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      if (isWindowPress(event) || event.shiftKey) event.preventDefault();
    },
  };
}
