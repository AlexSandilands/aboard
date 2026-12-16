import {
  normalizeWorkspaceKey,
  repositoryAddressOf,
  TaskOrigin,
  type BackupRow,
  type BoardDump,
  type Requester,
} from "@repo/contracts";

// What a board's dump needs to be a board on the other server (ADR 0037, docs/features/board-moves.md#what-fits-the-other-server).
// Pure: the folders and addresses they need are read by whoever calls them.

/** Projects of one repository, by its address, archived ones included: Cortex finds a project by it, so it can't have two. */
export function sharedRepositories(
  projects: ReadonlyArray<{ id: string; title: string; repository: string | null; archived: boolean }>,
): Array<{ repository: string; projects: string[] }> {
  const byAddress = new Map<string, string[]>();
  for (const project of projects) {
    if (!project.repository) continue;
    const names = byAddress.get(project.repository) ?? [];
    names.push(project.archived ? `${project.title} (archived)` : project.title);
    byAddress.set(project.repository, names);
  }
  return [...byAddress].flatMap(([repository, names]) => (names.length > 1 ? [{ repository, projects: names }] : []));
}

const originOf = (row: BackupRow): TaskOrigin | null => {
  try {
    return TaskOrigin.safeParse(JSON.parse(String(row.origin_json ?? "null"))).data ?? null;
  } catch {
    return null;
  }
};

/**
 * A computer's board as a cloud board: each project keeps its repository (or the one its folder's `origin` names, from
 * `origins`) and loses its folder and its machine, and every task counts as approved by the owner's move, except one
 * known to have come from an email, which waits as it did. A project with no repository whose folder is on
 * `folderMachine`, the computer's machine on Cortex, becomes that folder on it (cortex.md#projects-by-machine-and-folder);
 * with no such machine it is left with neither key.
 */
export function fitForCortex(
  dump: BoardDump,
  {
    origins,
    folderMachine = null,
    by,
    at,
  }: { origins: ReadonlyMap<string, string>; folderMachine?: string | null; by: Requester; at: string },
): BoardDump {
  const projects = dump.projects.map((project) => {
    const id = String(project.id);
    const given = project.repository ? repositoryAddressOf(String(project.repository)) : null;
    const repository = given ?? origins.get(id) ?? null;
    const folder = !repository && folderMachine && project.workspace_root ? String(project.workspace_root) : null;
    return {
      ...project,
      repository,
      workspace_root: null,
      workspace_key: null,
      run_on: folder ? folderMachine : null,
      machine_id: folder ? folderMachine : null,
      machine_folder: folder,
      machine_folder_key: folder ? normalizeWorkspaceKey(folder) : null,
    };
  });
  const tasks = dump.tasks.map((bundle) => {
    const origin = originOf(bundle.task);
    const fromEmail = origin?.cameFrom === "email";
    const task: BackupRow = {
      ...bundle.task,
      run_on: null,
      origin_json: JSON.stringify(origin ?? { ...by, cameFrom: null }),
      // Sealed when the board opens: what was approved is the task as it arrived.
      approval_json: fromEmail
        ? null
        : JSON.stringify({ how: "moved", by, at, content: null, place: null, drifted: false, begun: false }),
    };
    return { ...bundle, task };
  });
  return { ...dump, projects, tasks };
}

/**
 * A cloud board as a computer's: each project gets the folder a board here has for the same repository (`folders`, by
 * address), or its own folder when that is on one of this computer's runners (`ownMachines`, by Cortex's id for them),
 * unless two of its projects would share it; the rest are left without one, to be chosen later. Machines here aren't
 * Cortex's, so nothing keeps one.
 */
export function fitForComputer(
  dump: BoardDump,
  folders: ReadonlyMap<string, string>,
  ownMachines: ReadonlySet<string> = new Set(),
): BoardDump {
  const used = new Set<string>();
  const projects = dump.projects.map((project) => {
    const own =
      project.machine_id && project.machine_folder && ownMachines.has(String(project.machine_id))
        ? String(project.machine_folder)
        : undefined;
    const folder = project.repository ? folders.get(String(project.repository)) : own;
    const key = folder ? normalizeWorkspaceKey(folder) : null;
    const free = folder && key && !used.has(key);
    if (free) used.add(key);
    return {
      ...project,
      workspace_root: free ? folder : null,
      workspace_key: free ? key : null,
      run_on: null,
      machine_id: null,
      machine_folder: null,
      machine_folder_key: null,
    };
  });
  const tasks = dump.tasks.map((bundle) => ({ ...bundle, task: { ...bundle.task, run_on: null } }));
  return { ...dump, projects, tasks };
}
