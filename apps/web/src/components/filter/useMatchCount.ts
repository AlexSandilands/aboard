import { useMemo } from "react";
import { buildLanes } from "~/components/board/board.logic";
import { useAppliedProjectFilter, useBoardFilters } from "~/components/board/boardNavigation";
import { laneFilters, useMatching } from "~/components/board/useBoardLanes";
import { laneTaskCount } from "~/components/list/list.logic";
import { useBoard } from "~/state/queries";
import { filtersOf, type FilterTerm } from "./filterTerms.logic";

/**
 * How many tasks the board and the list show with a set of filters: the current ones with no `terms`. It builds the
 * board's lanes each time, so only what is open asks.
 */
export function useCountTasks(): (terms?: ReadonlyArray<FilterTerm>, text?: string) => number {
  const board = useBoard().data;
  const filters = useBoardFilters();
  const projectIds = useAppliedProjectFilter();
  const { archivedTasks, descriptions, now } = useMatching();
  const { found } = descriptions;
  return useMemo(
    () =>
      (terms, text = filters.text) => {
        if (!board) return 0;
        const set = terms ? filtersOf(terms, text) : { filters, projectIds };
        const applied = laneFilters(set.filters, set.filters.inProgress ? [] : set.projectIds, {
          // The descriptions found are those of this search.
          descriptions: text === filters.text ? found : undefined,
          now,
        });
        return laneTaskCount(buildLanes(board, applied, set.filters.archived ? archivedTasks : undefined));
      },
    [board, filters, projectIds, archivedTasks, found, now],
  );
}
