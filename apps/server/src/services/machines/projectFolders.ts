import type { MachineCheckout, ProjectFolder } from "@repo/contracts";
import type { Core } from "../core.ts";

// Cortex's map of each project's folder on each machine (docs/features/fleet.md#projects-on-a-machine): kept from what
// the machines report and from the folders set up and cloned from the board. The runner's record is the truth on its
// disk; this is what it last said, so an offline machine's folder still shows and placement can tell which machines
// have a project without asking them.

/** How stale a row's `seen_at` may get before a report that says the same writes it again. */
const SEEN_REFRESH_MS = 10 * 60_000;

export interface ProjectFoldersService {
  /** The project's folder on each machine that has one, as last reported. */
  forProject(projectId: string): ProjectFolder[];
  /** The machine's folder of each project it has one for. */
  forMachine(machineId: string): ProjectFolder[];
  get(machineId: string, projectId: string): ProjectFolder | null;
  /**
   * Keeps what the machine just reported of the board's projects: each folder it has (ready or missing) in place of what
   * it said before, and a project it no longer has one for dropped. A folder project's key on its machine stays,
   * whatever the machine says: it is where the project is, even before the machine has taken it up.
   */
  report(machineId: string, checkouts: readonly MachineCheckout[]): void;
  /** A folder just set up there, or cloned and set: ready, as the machine recorded it, and not yet seen in a report. */
  chosen(machineId: string, projectId: string, path: string, remote: string | null): void;
}

export function createProjectFoldersService(core: Core): ProjectFoldersService {
  const { repos } = core;
  return {
    forProject: (projectId) => repos.projectFolders.forProject(projectId),
    forMachine: (machineId) => repos.projectFolders.forMachine(machineId),
    get: (machineId, projectId) => repos.projectFolders.get(projectId, machineId),

    report(machineId, checkouts) {
      const reported = new Map(
        checkouts.flatMap((c) => (c.path && c.state !== "not-set-up" ? [[c.projectId, { ...c, path: c.path }]] : [])),
      );
      const before = new Map(repos.projectFolders.forMachine(machineId).map((row) => [row.projectId, row]));
      const keyed = (projectId: string) => repos.projects.get(projectId)?.onMachine?.machineId === machineId;
      const now = core.now();
      const fresh = (row: ProjectFolder) =>
        row.seenAt !== null && now.getTime() - new Date(row.seenAt).getTime() < SEEN_REFRESH_MS;
      const gone = [...before.values()].filter((row) => !reported.has(row.projectId) && !keyed(row.projectId));
      const changed = [...reported.values()].flatMap((c) => {
        const project = repos.projects.get(c.projectId);
        // A project the board doesn't have (deleted, moved away): the machine is asked to forget it (projects.ts).
        if (!project) return [];
        const row = before.get(c.projectId);
        const remote = project.repository ?? project.onMachine?.remote ?? row?.remote ?? null;
        const next: ProjectFolder = {
          projectId: c.projectId,
          machineId,
          path: c.path,
          remote,
          state: c.state === "missing" ? "missing" : "ready",
          seenAt: now.toISOString(),
        };
        const same = row && row.path === next.path && row.state === next.state && row.remote === next.remote;
        return same && fresh(row) ? [] : [next];
      });
      // Reported every half-minute or so: most reports say what is stored already and write nothing.
      if (gone.length === 0 && changed.length === 0) return;
      core.write(() => {
        if (!repos.fleet.get(machineId)) return;
        for (const row of gone) repos.projectFolders.delete(row.projectId, machineId);
        for (const row of changed) repos.projectFolders.put(row);
      });
    },

    chosen(machineId, projectId, path, remote) {
      core.write(() => {
        if (!repos.fleet.get(machineId) || !repos.projects.get(projectId)) return;
        repos.projectFolders.put({
          projectId,
          machineId,
          path,
          remote,
          state: "ready",
          // Seen only once the machine reports it: until then an offline machine's folder claims nothing.
          seenAt: null,
        });
      });
    },
  };
}
