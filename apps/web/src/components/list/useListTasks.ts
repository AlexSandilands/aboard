import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { useMemo, useState } from "react";
import { isAgentWorking } from "~/components/board/agentWorking.logic";
import { useOfflineMachines } from "~/components/board/useAgentWorking";
import { useBoardLanes } from "~/components/board/useBoardLanes";
import type { DescriptionSearch } from "~/components/filter/descriptionSearch.logic";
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
): { groups: ListGroups; others: ReadonlyArray<TaskSummary>; descriptions: DescriptionSearch } {
  const sorts = useBoardView((s) => s.columnSorts);
  const { lanes, archivedTasks, applied, descriptions } = useBoardLanes(board, projectIds, { priorityLane: false });
  const runs = board.sail.active;
  const offline = useOfflineMachines();
  const built = useMemo(() => {
    const groups = listGroups(
      lanes,
      sorts,
      board.projects.map((project) => project.id),
    );
    return sortGroups(groups, sort, (task) => isAgentWorking(task, runs, offline));
  }, [lanes, sorts, board.projects, sort, runs, offline]);
  // Keeps a status whose tasks are the same as it was, so its rows aren't drawn again.
  const [stable, setStable] = useState({ built, groups: built });
  let groups = stable.groups;
  if (stable.built !== built) {
    groups = reuseUnchangedGroups(stable.groups, built);
    setStable({ built, groups });
  }
  const others = useMemo(
    () =>
      sortTasks(otherProjectMatches(board, applied, archivedTasks, sorts), sort, (task) =>
        isAgentWorking(task, runs, offline),
      ),
    [board, applied, archivedTasks, sorts, sort, runs, offline],
  );
  return { groups, others, descriptions };
}
