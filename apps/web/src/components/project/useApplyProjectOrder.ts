import type { BoardSnapshot } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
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
