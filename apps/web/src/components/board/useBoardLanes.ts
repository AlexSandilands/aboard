import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo, useState } from "react";
import type { DescriptionSearch } from "~/components/filter/descriptionSearch.logic";
import { useDescriptionSearch } from "~/components/filter/useDescriptionSearch";
import { useNow } from "~/hooks/useNow";
import { useArchivedTasks } from "~/state/queries";
import { useBoardView } from "~/state/ui";
import { buildLanes, reuseUnchangedLanes, type BoardFilters, type Lane } from "./board.logic";
import { filtersByDate, type FilterState } from "./boardFilters.logic";
import { useBoardFilters } from "./boardNavigation";

/** The URL's filters as `buildLanes` takes them. */
export const laneFilters = (
  filters: FilterState,
  projectIds: ReadonlyArray<string>,
  { priorityLane = false, ...found }: Pick<BoardFilters, "priorityLane" | "descriptions" | "now"> = {},
): BoardFilters => ({
  projectIds,
  search: filters.text,
  attentionOnly: filters.attention,
  hasPrOnly: filters.hasPr,
  labels: filters.labels,
  epicId: filters.epicId,
  inProgressOnly: filters.inProgress,
  priorityLane,
  taskFilters: filters,
  ...found,
});

const EVERY_MINUTE = 60_000;

/** What the filters look at besides the board: archived tasks, what the server found by description, and the time. */
export function useMatching(): {
  archivedTasks: ReadonlyArray<TaskSummary> | undefined;
  descriptions: DescriptionSearch;
  /** 0 while no filter is about a date. */
  now: number;
} {
  const filters = useBoardFilters();
  const archivedQuery = useArchivedTasks(filters.archived);
  const descriptions = useDescriptionSearch();
  const byDate = filtersByDate(filters);
  const clock = useNow(EVERY_MINUTE, byDate);
  return {
    archivedTasks: filters.archived ? archivedQuery.data : undefined,
    descriptions,
    now: byDate ? clock.getTime() : 0,
  };
}

/**
 * The tasks a view of the board shows, filtered and in their columns' order, as lanes: what the board draws and the
 * list flattens (`list.logic.ts`). `projectIds` scopes them, none being every project, and `priorityLane` gathers the
 * priority tasks of all projects in a lane of their own.
 */
export function useBoardLanes(
  board: BoardSnapshot,
  projectIds: ReadonlyArray<string>,
  { priorityLane }: { priorityLane: boolean },
): {
  lanes: ReadonlyArray<Lane>;
  archivedTasks: ReadonlyArray<TaskSummary> | undefined;
  /** What the lanes were built with. */
  applied: BoardFilters;
  descriptions: DescriptionSearch;
} {
  const filters = useBoardFilters();
  const { archivedTasks, descriptions, now } = useMatching();
  const { found } = descriptions;
  const columnSorts = useBoardView((s) => s.columnSorts);
  const applied = useMemo(
    () => laneFilters(filters, projectIds, { priorityLane, descriptions: found, now }),
    [filters, projectIds, priorityLane, found, now],
  );
  const builtLanes = useMemo(
    () => buildLanes(board, applied, archivedTasks, columnSorts),
    [board, applied, archivedTasks, columnSorts],
  );
  // Keep unchanged lanes referentially stable across rebuilds so memoized lanes skip rendering.
  const [stableLanes, setStableLanes] = useState({ built: builtLanes, lanes: builtLanes });
  let lanes = stableLanes.lanes;
  if (stableLanes.built !== builtLanes) {
    lanes = reuseUnchangedLanes(stableLanes.lanes, builtLanes);
    setStableLanes({ built: builtLanes, lanes });
  }
  return { lanes, archivedTasks, applied, descriptions };
}
