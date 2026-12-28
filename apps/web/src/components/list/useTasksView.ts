import { useIsMobile } from "~/hooks/useMediaQuery";
import { useListView } from "~/state/ui";
import type { TasksView } from "./list.logic";

/** The view the board's tasks are shown in: the one picked on this device, else the list on a phone's width. */
export function useTasksView(): TasksView {
  const picked = useListView((s) => s.view);
  const narrow = useIsMobile();
  return picked ?? (narrow ? "list" : "board");
}
