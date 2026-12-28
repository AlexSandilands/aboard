import { useCallback } from "react";
import { useJumpToTask, useSetTaskExpanded, useTaskExpanded } from "~/components/board/boardNavigation";
import { isMobileNow } from "~/hooks/useMediaQuery";
import { closeTaskWindow } from "./taskWindowExit";

/**
 * Shows the open task's card on the board, or its row in the list: the panel's action, its menu and the shortcut. The
 * task window would cover it, so the task docks first, and closes on a phone, which has no side to dock to.
 */
export function useJumpToOpenTask() {
  const jump = useJumpToTask();
  const expanded = useTaskExpanded();
  const setExpanded = useSetTaskExpanded();
  return useCallback(
    (taskId: string) => {
      if (expanded && !isMobileNow()) {
        void setExpanded(false).then(() => jump(taskId));
        return;
      }
      if (expanded) closeTaskWindow();
      jump(taskId);
    },
    [jump, expanded, setExpanded],
  );
}
