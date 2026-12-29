import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo, useState } from "react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { laneFilters, useBoardLanes } from "~/components/board/useBoardLanes";
import { taskActiveRuns } from "~/components/sail/sail.logic";
import { useBoardView } from "~/state/ui";
import {
  listGroups,
  otherProjectMatches,
  reuseUnchangedGroups,
  sortGroups,
  sortTasks,
  type ListGroups,
  type ListSort,
} from "./list.logic";

/**
 * The list's tasks: the same ones the board shows, by status, in the same order unless a heading's `sort` is on. `others`
 * is what a search finds outside the chosen projects, which a heading sorts as one list, like the section it shows in.
 */
export function useListTasks(
  board: BoardSnapshot,
  projectIds: ReadonlyArray<string>,
  sort: ListSort | null,
): { groups: ListGroups; others: ReadonlyArray<TaskSummary> } {
  const filters = useBoardFilters();
  const sorts = useBoardView((s) => s.columnSorts);
  const { lanes, archivedTasks } = useBoardLanes(board, projectIds, { priorityLane: false });
  const { sail } = board;
  const built = useMemo(() => {
    const groups = listGroups(
      lanes,
      sorts,
      board.projects.map((project) => project.id),
    );
    return sortGroups(groups, sort, (taskId) => taskActiveRuns(sail, taskId).length > 0);
  }, [lanes, sorts, board.projects, sort, sail]);
  // Keeps a status whose tasks are the same as it was, so its rows aren't drawn again.
  const [stable, setStable] = useState({ built, groups: built });
  let groups = stable.groups;
  if (stable.built !== built) {
    groups = reuseUnchangedGroups(stable.groups, built);
    setStable({ built, groups });
  }
  const others = useMemo(
    () =>
      sortTasks(
        otherProjectMatches(board, laneFilters(filters, projectIds, false), archivedTasks, sorts),
        sort,
        (taskId) => taskActiveRuns(board.sail, taskId).length > 0,
      ),
    [board, filters, projectIds, archivedTasks, sorts, sort],
  );
  return { groups, others };
}
