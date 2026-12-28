import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo, useState } from "react";
import { useArchivedTasks } from "~/state/queries";
import { useBoardView } from "~/state/ui";
import { buildLanes, reuseUnchangedLanes, type Lane } from "./board.logic";
import { useBoardFilters } from "./boardNavigation";

/**
 * The tasks a view of the board shows, filtered and in their columns' order, as lanes: what the board draws and the
 * list flattens (`list.logic.ts`). `projectIds` scopes them, none being every project, and `priorityLane` gathers the
 * priority tasks of all projects in a lane of their own.
 */
export function useBoardLanes(
  board: BoardSnapshot,
  projectIds: ReadonlyArray<string>,
  { priorityLane }: { priorityLane: boolean },
): { lanes: ReadonlyArray<Lane>; archivedTasks: ReadonlyArray<TaskSummary> | undefined } {
  const filters = useBoardFilters();
  const archivedQuery = useArchivedTasks(filters.archived);
  const archivedTasks = filters.archived ? archivedQuery.data : undefined;
  const columnSorts = useBoardView((s) => s.columnSorts);
  const builtLanes = useMemo(
    () =>
      buildLanes(
        board,
        {
          projectIds,
          search: filters.text,
          attentionOnly: filters.attention,
          hasPrOnly: filters.hasPr,
          labels: filters.labels,
          epicId: filters.epicId,
          inProgressOnly: filters.inProgress,
          priorityLane,
          taskFilters: filters,
        },
        archivedTasks,
        columnSorts,
      ),
    [board, projectIds, filters, priorityLane, archivedTasks, columnSorts],
  );
  // Keep unchanged lanes referentially stable across rebuilds so memoized lanes skip rendering.
  const [stableLanes, setStableLanes] = useState({ built: builtLanes, lanes: builtLanes });
  let lanes = stableLanes.lanes;
  if (stableLanes.built !== builtLanes) {
    lanes = reuseUnchangedLanes(stableLanes.lanes, builtLanes);
    setStableLanes({ built: builtLanes, lanes });
  }
  return { lanes, archivedTasks };
}
