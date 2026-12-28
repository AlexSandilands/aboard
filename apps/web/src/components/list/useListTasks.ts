import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo, useState } from "react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { laneFilters, useBoardLanes } from "~/components/board/useBoardLanes";
import { useBoardView } from "~/state/ui";
import { listGroups, otherProjectMatches, reuseUnchangedGroups, type ListGroups } from "./list.logic";

/**
 * The list's tasks: the same ones the board shows, in the same order, by status. `others` is what a search finds outside
 * the chosen projects.
 */
export function useListTasks(
  board: BoardSnapshot,
  projectIds: ReadonlyArray<string>,
): { groups: ListGroups; others: ReadonlyArray<TaskSummary> } {
  const filters = useBoardFilters();
  const sorts = useBoardView((s) => s.columnSorts);
  const { lanes, archivedTasks } = useBoardLanes(board, projectIds, { priorityLane: false });
  const built = useMemo(
    () =>
      listGroups(
        lanes,
        sorts,
        board.projects.map((project) => project.id),
      ),
    [lanes, sorts, board.projects],
  );
  // Keeps a status whose tasks are the same as it was, so its rows aren't drawn again.
  const [stable, setStable] = useState({ built, groups: built });
  let groups = stable.groups;
  if (stable.built !== built) {
    groups = reuseUnchangedGroups(stable.groups, built);
    setStable({ built, groups });
  }
  const others = useMemo(
    () => otherProjectMatches(board, laneFilters(filters, projectIds, false), archivedTasks, sorts),
    [board, filters, projectIds, archivedTasks, sorts],
  );
  return { groups, others };
}
