import type { BoardSnapshot } from "@repo/contracts";
import { useDeferredValue } from "react";
import { BoardContext } from "~/components/board/BoardContext";
import { NoProjects } from "~/components/board/BoardEmpty";
import { useBoardFilters, useSelectedTaskId } from "~/components/board/boardNavigation";
import { PickArea } from "~/components/board/PickArea";
import { useBoardFlip } from "~/components/board/cardMotion";
import { useCardContext } from "~/components/board/useCardContext";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { useListView } from "~/state/ui";
import { EpicHeading } from "./EpicHeading";
import { isNarrowed } from "./list.logic";
import { PhoneList } from "./PhoneList";
import { TaskTable } from "./TaskTable";
import { useListTasks } from "./useListTasks";

/**
 * The board's tasks as a list: a table on a computer, a page of cards per status on a phone. It shows what the board
 * does (filters, search, project scope, column sorts), so switching between them loses nothing. On a computer its headings
 * can sort it another way. A script of its own, loaded when the list is first shown.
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
  // A phone has no headings to change it by, so it keeps the board's order.
  const sort = useListView((s) => s.sort);
  // Deferred like the board's: the panel's slide starts before the row's highlight is drawn.
  const selectedTaskId = useDeferredValue(useSelectedTaskId());
  const { groups, others } = useListTasks(board, projectFilter, phone ? null : sort);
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
        <EpicHeading />
        <PickArea>
          {phone ? <PhoneList {...shown} /> : <TaskTable {...shown} selectedTaskId={selectedTaskId} />}
        </PickArea>
      </div>
    </BoardContext>
  );
}
