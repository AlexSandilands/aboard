import { useGeneralProject } from "~/state/mutations";
import { usePalette } from "~/state/ui";

/**
 * Opens the new-task form in the General project, which the server unarchives or makes again when needed. `fromMenu` is
 * for a caller with nothing on screen to show `pending` on.
 */
export function useNewGeneralTask({ fromMenu = false } = {}): { start: () => void; pending: boolean } {
  const general = useGeneralProject(fromMenu ? { doing: "Opening General…" } : undefined);
  return {
    pending: general.isPending,
    start: () => {
      if (general.isPending) return;
      general.mutate(undefined, {
        onSuccess: (project) => usePalette.getState().openPalette({ kind: "new-task", projectId: project.id }),
      });
    },
  };
}
