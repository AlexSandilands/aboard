import type { BoardSnapshot, Project } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useReorderProjects } from "~/state/mutations";
import { queryKeys } from "~/state/queries";

/**
 * Saves a new order of every project, applying it to the board cache first so the lanes, the sidebar list and the
 * project filter follow at once. The server's project.upserted events carry the new positions; on error the board is
 * refetched.
 */
export function useApplyProjectOrder(): (ids: string[]) => void {
  const queryClient = useQueryClient();
  const { mutate } = useReorderProjects();
  return useCallback(
    (ids: string[]) => {
      queryClient.setQueryData<BoardSnapshot>(queryKeys.board, (current) => {
        if (!current) return current;
        const byId = new Map(current.projects.map((p) => [p.id, p]));
        return { ...current, projects: ids.flatMap((id) => byId.get(id) ?? []) };
      });
      mutate(ids, {
        onError: () => void queryClient.invalidateQueries({ queryKey: queryKeys.board }),
      });
    },
    [queryClient, mutate],
  );
}

/**
 * The projects in the order a drop just asked for, until `projects` itself changes. The board cache is updated at once,
 * but TanStack Query hands the new list to components a task later, after dnd-kit has already cleared the dropped
 * row's transform; showing the dropped order meanwhile stops the row sliding back to its old place before it moves.
 */
export function useDroppedOrder(projects: ReadonlyArray<Project>): [ReadonlyArray<Project>, (ids: string[]) => void] {
  const [dropped, setDropped] = useState<{ ids: string[]; from: ReadonlyArray<Project> } | null>(null);
  const shown = useMemo(() => {
    if (!dropped || dropped.from !== projects) return projects;
    const byId = new Map(projects.map((p) => [p.id, p]));
    const ordered = dropped.ids.flatMap((id) => byId.get(id) ?? []);
    return ordered.length === projects.length ? ordered : projects;
  }, [dropped, projects]);
  const remember = useCallback((ids: string[]) => setDropped({ ids, from: projects }), [projects]);
  return [shown, remember];
}
