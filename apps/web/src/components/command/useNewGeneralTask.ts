import { useGeneralProject } from "~/state/mutations";
import { usePalette } from "~/state/ui";

/**
 * Opens the new-task form in the General project, which the server unarchives or makes again when needed. `fromMenu` is
 * for a caller with nothing on screen to show `pending` on. The form hangs off the promise, not a per-call `onSuccess`,
 * which TanStack Query drops once the caller is gone: a phone's sidebar closes before the server has answered.
 */
export function useNewGeneralTask({ fromMenu = false } = {}): { start: () => void; pending: boolean } {
  const general = useGeneralProject(fromMenu ? { doing: "Opening General…" } : undefined);
  return {
    pending: general.isPending,
    start: () => {
      if (general.isPending) return;
      general.mutateAsync(undefined).then(
        (project) => usePalette.getState().openPalette({ kind: "new-task", projectId: project.id }),
        () => {}, // the hook says so
      );
    },
  };
}
