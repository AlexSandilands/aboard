import { useMemo } from "react";
import { useArchivedTasks, useBoard } from "~/state/queries";
import { useBoardPick } from "~/state/ui";
import { pickedTasks } from "./bulkMenu.logic";

/** The picked tasks that still exist, in number order. */
export function usePickedTasks() {
  const picked = useBoardPick((s) => s.picked);
  const boardTasks = useBoard().data?.tasks;
  // Archived cards (Show archived) aren't in the board snapshot; their query is already cached while they are shown.
  const archivedTasks = useArchivedTasks(false).data;
  return useMemo(
    () => pickedTasks(picked, [...(boardTasks ?? []), ...(archivedTasks ?? [])]),
    [picked, boardTasks, archivedTasks],
  );
}
