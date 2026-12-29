import { useGeneralProject } from "~/state/mutations";
import { usePalette } from "~/state/ui";

/**
 * Opens the new-task form in the General project, which the server unarchives or makes again when needed. The form hangs
 * off the promise, not a per-call `onSuccess`, which TanStack Query drops once the caller is gone: the palette may be
 * closed before the server has answered.
 */
export function useNewGeneralTask(): () => void {
  const general = useGeneralProject({ doing: "Opening General…" });
  return () => {
    if (general.isPending) return;
    general.mutateAsync(undefined).then(
      (project) => usePalette.getState().openPalette({ kind: "new-task", projectId: project.id }),
      () => {}, // the hook says so
    );
  };
}
