import type { Project } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { withLoadingToast } from "~/state/mutations";
import { queryKeys } from "~/state/queries";

/** Archived projects aren't in the board snapshot; Settings lists them so they can be restored. Kept live by useBoardEvents. */
export function useArchivedProjects(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.archivedProjects,
    queryFn: async ({ signal }) => {
      const projects = await api<Project[]>("/api/projects?includeArchived=true", { signal });
      return projects.filter((p) => p.archivedAt !== null);
    },
    enabled,
    staleTime: 0,
  });
}

/** `doing` is what a loading toast says while it runs, for a toast's Undo: it has no button left to be busy on. */
export function useUnarchiveProject(doing?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => {
      const send = () =>
        api<Project>(`/api/projects/${encodeURIComponent(id)}`, { method: "PATCH", body: { archived: false } });
      return doing ? withLoadingToast(doing, send) : send();
    },
    // The server republishes the lane's tasks; refetching the board too covers a missed event.
    // Also used by the archive toast's Undo.
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.archivedProjects }),
        queryClient.invalidateQueries({ queryKey: queryKeys.board }),
      ]),
    onError: (error) =>
      toastManager.add({ type: "error", title: "Couldn't restore project", description: error.message }),
  });
}
