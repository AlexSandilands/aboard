import type { Project } from "@repo/contracts";
import { useCallback, useMemo, useState } from "react";
import { useReorderProjects } from "~/state/mutations";

/** Saves a new order of every project; the lanes, the sidebar and its menu of listed projects follow at once. */
export const useApplyProjectOrder = (): ((ids: string[]) => void) => useReorderProjects().mutate;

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
