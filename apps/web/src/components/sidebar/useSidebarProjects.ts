import type { AppSettings, Project } from "@repo/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useUpdateSettings } from "~/state/mutations";
import { queryKeys, useUnlistedProjects } from "~/state/queries";
import { splitProjects, withListed } from "./projects.logic";

const NO_PROJECTS: Project[] = [];

/** The projects the sidebar lists, the ones under "more", and every project's id in lane order. */
export function useSidebarProjects(projects: ReadonlyArray<Project>) {
  const { shown: unlisted } = useUnlistedProjects();
  return useMemo(
    () => ({
      ...(unlisted ? splitProjects(projects, unlisted) : { listed: NO_PROJECTS, more: NO_PROJECTS }),
      allIds: projects.map((p) => p.id),
    }),
    [projects, unlisted],
  );
}

/**
 * Lists a project in the sidebar or leaves it out. Built from the cache, which settings writes patch at once, so a quick
 * second change builds on the first instead of undoing it. Does nothing before the settings are read: the whole list is
 * written, so it would list every project left out before.
 */
export function useSetProjectListed(projects: ReadonlyArray<Project>) {
  const queryClient = useQueryClient();
  const { mutate } = useUpdateSettings("Couldn't save the sidebar's projects");
  return useCallback(
    (projectId: string, listed: boolean) => {
      const current = queryClient.getQueryData<AppSettings>(queryKeys.settings)?.unlistedProjects;
      if (!current) return;
      const ids = projects.map((p) => p.id);
      mutate({ unlistedProjects: withListed(current, projectId, listed, ids) });
    },
    [queryClient, mutate, projects],
  );
}
