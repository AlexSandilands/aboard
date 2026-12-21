import type { AddedProject, CreateProjectInput } from "@repo/contracts";
import { useMutation } from "@tanstack/react-query";
import { useThisComputerInstanceId } from "~/components/settings/fleet/ThisComputerRow";
import { useFleet } from "~/state/fleet";
import { useLetInLocally, useMachineFsBrowse } from "~/state/queries";
import { api } from "~/lib/api";
import { canBrowseFolders } from "./addProject.logic";
import { filterBrowseEntries, isPathQuery, resolveSubmitPath, splitBrowseQuery } from "./palette.logic";

/**
 * T3-style path typing on a machine: the directory part of `query` is listed by the machine (`fs.browse`), the leaf
 * filters it, and `resolved` is the absolute folder Enter would pick there, with the `repository` it is a checkout of
 * once the machine has said.
 */
export function useFolderBrowse(query: string, machineId: string | null, enabled: boolean) {
  const { directory, leaf } = splitBrowseQuery(query);
  const browse = useMachineFsBrowse(machineId, directory, enabled && directory.length > 0 && isPathQuery(query));
  const listing = browse.data;
  const resolved = resolveSubmitPath(query, listing);
  // A folder typed without a closing slash is only named in its parent's listing, so it is asked about by itself.
  const named = resolved.ok && leaf !== "";
  const picked = useMachineFsBrowse(machineId, named ? resolved.path : "", enabled && named);
  return {
    leaf,
    listing,
    entries: listing ? filterBrowseEntries(listing.entries, leaf) : [],
    isPending: browse.isPending && browse.fetchStatus !== "idle",
    error: browse.error,
    resolved,
    repository: (named ? picked.data : listing)?.repository ?? null,
  };
}

/**
 * Creates a project without the shared mutation's error toast, so callers can treat
 * CONFLICT ("already on the board") as information rather than failure.
 */
export function useAddProject() {
  return useMutation({
    mutationFn: (input: CreateProjectInput) => api<AddedProject>("/api/projects", { body: input }),
  });
}

/**
 * Whether this browser can offer folders on disk to add as a project: on the board's own computer, or in the desktop
 * app once its computer is one of the board's machines (canBrowseFolders).
 */
export function useCanBrowseFolders(): boolean {
  const local = useLetInLocally();
  const thisComputer = useThisComputerInstanceId();
  // The Fleet only matters to the desktop app on a board that didn't let it in locally.
  const fleet = useFleet(local !== true && thisComputer !== null);
  return canBrowseFolders({ local, thisComputer, machines: fleet.data?.machines });
}
