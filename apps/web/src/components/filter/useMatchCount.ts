import { useMemo } from "react";
import { useAppliedProjectFilter, useBoardFilters } from "~/components/board/boardNavigation";
import { laneFilters, useMatching } from "~/components/board/useBoardLanes";
import { shownTaskCount } from "~/components/list/list.logic";
import { useTasksView } from "~/components/list/useTasksView";
import { useBoard } from "~/state/queries";
import { filtersOf, type FilterTerm } from "./filterTerms.logic";

/**
 * How many tasks the view on the page, the board or the list, shows with a set of filters: the current ones with no
 * `terms`. It goes through all the tasks each time, so only what is open asks.
 */
export function useCountTasks(): (terms?: ReadonlyArray<FilterTerm>, text?: string) => number {
  const board = useBoard().data;
  const view = useTasksView();
  const filters = useBoardFilters();
  const projectIds = useAppliedProjectFilter();
  const { archivedTasks, descriptions, now } = useMatching();
  const { found } = descriptions;
  return useMemo(
    () =>
      (terms, text = filters.text) => {
        if (!board) return 0;
        const set = terms ? filtersOf(terms, { text, mistakes: "" }) : { filters, projectIds };
        const applied = laneFilters(set.filters, set.filters.inProgress ? [] : set.projectIds, {
          // The descriptions found are those of this search.
          descriptions: text === filters.text ? found : undefined,
          now,
        });
        return shownTaskCount(view, board, applied, set.filters.archived ? archivedTasks : undefined);
      },
    [board, view, filters, projectIds, archivedTasks, found, now],
  );
}
