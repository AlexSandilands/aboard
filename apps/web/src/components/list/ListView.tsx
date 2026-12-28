import type { BoardSnapshot } from "@repo/contracts";
import { useDeferredValue } from "react";
import { BoardContext } from "~/components/board/BoardContext";
import { NoProjects } from "~/components/board/BoardEmpty";
import { ActiveLabelFilters, FiltersActive } from "~/components/board/BoardHeader";
import {
  useBoardFilters,
  useLabelFilter,
  useSelectedTaskId,
  useSetLabelFilter,
} from "~/components/board/boardNavigation";
import { useBoardFlip } from "~/components/board/cardMotion";
import { useCardContext } from "~/components/board/useCardContext";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { EpicHeading } from "./EpicHeading";
import { isNarrowed } from "./list.logic";
import { PhoneList } from "./PhoneList";
import { TaskTable } from "./TaskTable";
import { useListTasks } from "./useListTasks";

/**
 * The board's tasks as a list: a table on a computer, a page of cards per status on a phone. It shows what the board
 * does (filters, search, project scope, column sorts), so switching between them loses nothing. A script of its own,
 * loaded when the list is first shown.
 */
export default function ListView({
  board,
  projectFilter,
}: {
  board: BoardSnapshot;
  projectFilter: ReadonlyArray<string>;
}) {
  useBoardFlip(board);
  const phone = useIsMobile();
  const context = useCardContext(board, "list");
  const filters = useBoardFilters();
  // Deferred like the board's: the panel's slide starts before the row's highlight is drawn.
  const selectedTaskId = useDeferredValue(useSelectedTaskId());
  const { groups, others } = useListTasks(board, projectFilter);
  if (board.projects.length === 0) return <NoProjects />;
  const shown = {
    groups,
    others,
    narrowed: isNarrowed(filters),
    showProject: board.projects.length > 1 && projectFilter.length !== 1,
    search: filters.text,
  };
  return (
    <BoardContext value={context}>
      <div className="@container/list flex min-h-0 flex-1 flex-col">
        {phone ? <PhoneFilters /> : null}
        <EpicHeading />
        {phone ? <PhoneList {...shown} /> : <TaskTable {...shown} selectedTaskId={selectedTaskId} />}
      </div>
    </BoardContext>
  );
}

/** The filters that are on, which a phone's top bar has no room for. The search and the epic show themselves. */
function PhoneFilters() {
  const filters = useBoardFilters();
  const labels = useLabelFilter();
  const setLabels = useSetLabelFilter();
  if (!isNarrowed({ ...filters, text: "", epicId: null })) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
      <FiltersActive />
      <ActiveLabelFilters selected={labels} onChange={(next) => void setLabels(next)} />
    </div>
  );
}
