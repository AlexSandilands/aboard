import {
  normalizeWorkspaceKey,
  repositoryAddressOf,
  TASK_BUNDLE_TABLES,
  TaskOrigin,
  type BackupRow,
  type BoardDump,
  type MigrationExtras,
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
 * An approval kept as it was, but sealed again when the board opens: what it was sealed against names the other server's
 * machines, which aren't here, so the next write would take it for a task moved since. One marked as changed since it
 * was approved keeps that mark, and what it was sealed against, as it no longer covers the task.
 */
function keptApproval(json: unknown): string | null {
  if (typeof json !== "string") return null;
  try {
    const approval = JSON.parse(json) as Record<string, unknown>;
    if (approval.drifted === true) return json;
    return JSON.stringify({ ...approval, content: null, place: null });
  } catch {
    return json;
  }
}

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
    keepApprovals = false,
  }: {
    origins: ReadonlyMap<string, string>;
    folderMachine?: string | null;
    by: Requester;
    at: string;
    /**
     * `approved`: from a board with no gate (an old board server's, #399), a task approved already keeps its approval and
     * the rest are approved by the move. `exactly`: from another Cortex (#410), every task keeps its approval or its
     * lack of one, so a task waiting for the owner still waits.
     */
    keepApprovals?: false | "approved" | "exactly";
  },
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
      machine_folder_remote: null,
    };
  });
  const tasks = dump.tasks.map((bundle) => {
    const origin = originOf(bundle.task);
    const fromEmail = origin?.cameFrom === "email";
    const kept = keepApprovals ? keptApproval(bundle.task.approval_json) : null;
    const task: BackupRow = {
      ...bundle.task,
      run_on: null,
      origin_json: JSON.stringify(origin ?? { ...by, cameFrom: null }),
      // Sealed when the board opens: what was approved is the task as it arrived.
      approval_json:
        kept ??
        (fromEmail || keepApprovals === "exactly"
          ? null
          : JSON.stringify({ how: "moved", by, at, content: null, place: null, drifted: false, begun: false })),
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
      machine_folder_remote: null,
    };
  });
  const tasks = dump.tasks.map((bundle) => ({ ...bundle, task: { ...bundle.task, run_on: null } }));
  return { ...dump, projects, tasks };
}

// --- A migration (#399, docs/features/board-moves.md#migrating-into-cortex) ---

export interface ProjectLike {
  id: string;
  title: string;
  repository: string | null;
  archived: boolean;
  tasks: number;
  createdAt: string;
}

/**
 * The projects a migration combines: of each repository two or more projects share, the one the others' tasks go into
 * (one that isn't archived, then the one with the most tasks, then the oldest), by the id of each of the others.
 */
export function combinedProjects(projects: readonly ProjectLike[]): Map<string, ProjectLike> {
  const byRepository = new Map<string, ProjectLike[]>();
  for (const project of projects) {
    if (!project.repository) continue;
    byRepository.set(project.repository, [...(byRepository.get(project.repository) ?? []), project]);
  }
  const into = new Map<string, ProjectLike>();
  for (const group of byRepository.values()) {
    if (group.length < 2) continue;
    const [target, ...rest] = [...group].sort(
      (a, b) =>
        Number(a.archived) - Number(b.archived) ||
        b.tasks - a.tasks ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
    for (const project of rest) into.set(project.id, target!);
  }
  return into;
}

/** A dump's projects as `combinedProjects` reads them. */
export function projectsOfDump(dump: BoardDump): ProjectLike[] {
  const tasks = new Map<string, number>();
  for (const { task } of dump.tasks) {
    if (task.deleted_at != null) continue;
    tasks.set(String(task.project_id), (tasks.get(String(task.project_id)) ?? 0) + 1);
  }
  return dump.projects.map((p) => ({
    id: String(p.id),
    title: String(p.title),
    repository: p.repository ? String(p.repository) : null,
    archived: p.archived_at != null,
    tasks: tasks.get(String(p.id)) ?? 0,
    createdAt: String(p.created_at ?? ""),
  }));
}

/** Every row of a dump and its extras, by table, as references into them: changing a row changes it in place. */
function everyRow(dump: BoardDump, extras: MigrationExtras): BackupRow[][] {
  const tables: BackupRow[][] = [];
  for (const [table, rows] of Object.entries(dump)) {
    if (table !== "manifest" && table !== "tasks" && Array.isArray(rows)) tables.push(rows as BackupRow[]);
  }
  tables.push(dump.tasks.map((b) => b.task));
  for (const table of TASK_BUNDLE_TABLES) tables.push(dump.tasks.flatMap((b) => b[table]));
  for (const rows of Object.values(extras.tables)) if (rows) tables.push(rows);
  tables.push(extras.settings);
  return tables;
}

/** The rows without those whose key a row before them has. */
const firstOfEachKey = (rows: readonly BackupRow[], key: (row: BackupRow) => string): BackupRow[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const k = key(row);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/** The dump's manifest counts again, after rows were taken out. */
function recounted(dump: BoardDump): BoardDump {
  const counts = { ...dump.manifest.counts };
  for (const [table, rows] of Object.entries(dump)) {
    if (table === "manifest" || table === "tasks" || !Array.isArray(rows)) continue;
    if (table in counts) counts[table] = rows.length;
  }
  if ("tasks" in counts) counts.tasks = dump.tasks.length;
  for (const table of TASK_BUNDLE_TABLES) {
    if (table in counts) counts[table] = dump.tasks.reduce((n, b) => n + b[table].length, 0);
  }
  return { ...dump, manifest: { ...dump.manifest, counts } };
}

/**
 * An old local board as a migration brings it into Cortex, before `fitForCortex`:
 *
 * - Projects of one repository are combined (`combinedProjects`): every row that names one of the others names the one
 *   they go into, ids inside JSON included, and the others go. Cortex finds a project by its repository.
 * - A task a machine numbered (`#E7`) gets the board's next free number, keeping the old one in `moved_from_json` with
 *   `sameBoard`, so a reference to `#E7` still finds it.
 * - Rows that name a machine of the old server lose its id; its name stays.
 */
export function fitMigration(
  dump: BoardDump,
  extras: MigrationExtras,
  { board, at }: { board: string; at: string },
): { dump: BoardDump; extras: MigrationExtras } {
  // Copies, as rows are changed in place below.
  const copy = structuredClone({ dump, extras });
  let next = copy.dump;
  const more = copy.extras;

  const into = combinedProjects(projectsOfDump(next));
  if (into.size > 0) {
    const target = (id: BackupRow[string]): BackupRow[string] =>
      typeof id === "string" ? (into.get(id)?.id ?? id) : (id ?? null);
    const ids = [...into.keys()];
    for (const rows of everyRow(next, more)) {
      for (const row of rows) {
        if ("project_id" in row) row.project_id = target(row.project_id ?? null);
        if (row.scope_kind === "project") row.scope_id = target(row.scope_id ?? null);
        for (const [column, value] of Object.entries(row)) {
          if (!column.endsWith("_json") || typeof value !== "string") continue;
          let changed = value;
          for (const id of ids) if (changed.includes(id)) changed = changed.split(id).join(into.get(id)!.id);
          row[column] = changed;
        }
      }
    }
    next = {
      ...next,
      projects: next.projects.filter((p) => !into.has(String(p.id))),
      // A project's own switches win over those of the projects it takes in: the rows were all renamed to it above.
      sail_settings: firstOfEachKey(
        next.sail_settings,
        (r) => `${String(r.scope_kind)}:${String(r.scope_id)}:${String(r.automation)}`,
      ),
    };
    if (more.tables.sail_auto_pauses) {
      more.tables.sail_auto_pauses = firstOfEachKey(
        more.tables.sail_auto_pauses,
        (r) => `${String(r.automation)}:${String(r.project_id)}`,
      );
    }
  }

  const numbered = next.tasks
    .map((b) => b.task)
    .filter((task) => typeof task.number_prefix === "string" && task.number_prefix !== "")
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || Number(a.number) - Number(b.number));
  if (numbered.length > 0) {
    const counterRow = next.counters.find((r) => r.name === "task_number");
    const own = next.tasks.filter((b) => !b.task.number_prefix).map((b) => Number(b.task.number));
    let counter = Math.max(Number(counterRow?.value ?? 0), 0, ...own);
    for (const task of numbered) {
      counter += 1;
      task.moved_from_json = JSON.stringify({
        board,
        number: Number(task.number),
        numberPrefix: String(task.number_prefix),
        at,
        sameBoard: true,
      });
      task.number = counter;
      task.number_prefix = "";
    }
    if (counterRow) counterRow.value = counter;
    else next = { ...next, counters: [...next.counters, { name: "task_number", value: counter }] };
  }

  for (const row of more.tables.sail_runs ?? []) {
    for (const column of ["machine_id", "unreachable_machine_id", "sent_to_id", "ran_on_id"])
      if (column in row) row[column] = null;
  }
  for (const row of more.tables.repo_pr_reviews ?? []) if ("machine_id" in row) row.machine_id = null;
  for (const row of next.sail_custom) if ("machine_id" in row) row.machine_id = null;

  return { dump: recounted(next), extras: more };
}
