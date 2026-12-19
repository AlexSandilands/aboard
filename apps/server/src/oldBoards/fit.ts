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

// What an old board's dump needs to be a board on Cortex (#410, docs/features/board-moves.md#migrating-into-cortex). Pure:
// the folders and addresses they need are read by whoever calls them.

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
 * was approved keeps that mark, and what it was sealed against, as it no longer covers the task. A Trusted machine's
 * isn't kept: that machine isn't one of this server's, so lowering its trust here couldn't take the approval back.
 */
function keptApproval(json: unknown): string | null {
  if (typeof json !== "string") return null;
  try {
    const approval = JSON.parse(json) as Record<string, unknown>;
    if (approval.how === "trusted") return null;
    if (approval.drifted === true) return json;
    return JSON.stringify({ ...approval, content: null, place: null });
  } catch {
    return json;
  }
}

/**
 * A computer's board as a cloud board: each project keeps its repository and loses its folder and its machine. A project
 * with no repository whose folder is on `folderMachine`, the computer's machine on Cortex, becomes that folder on it
 * (cortex.md#projects-by-machine-and-folder); with no such machine it is left with neither key. Approvals follow
 * `keepApprovals`; a task known to have come from an email still waits for the owner.
 */
export function fitForCortex(
  dump: BoardDump,
  {
    folderMachine = null,
    by,
    at,
    keepApprovals,
  }: {
    folderMachine?: string | null;
    by: Requester;
    at: string;
    /**
     * `approved`: from a board with no gate (an old board server's, #399), a task approved already keeps its approval and
     * the rest are approved by the owner who brought them. `exactly`: from another Cortex (#410), every task keeps its
     * approval or its lack of one, so a task waiting for the owner still waits. `none`: brought by someone other than the
     * owner, whose say a file's approvals would stand on: every task waits for the owner.
     */
    keepApprovals: "approved" | "exactly" | "none";
  },
): BoardDump {
  const projects = dump.projects.map((project) => {
    const repository = project.repository ? repositoryAddressOf(String(project.repository)) : null;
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
    const kept = keepApprovals === "none" ? null : keptApproval(bundle.task.approval_json);
    const task: BackupRow = {
      ...bundle.task,
      run_on: null,
      origin_json: JSON.stringify(origin ?? { ...by, cameFrom: null }),
      // Sealed when the board opens: what was approved is the task as it arrived.
      approval_json:
        kept ??
        (fromEmail || keepApprovals !== "approved"
          ? null
          : JSON.stringify({ how: "moved", by, at, content: null, place: null, drifted: false, begun: false })),
    };
    return { ...bundle, task };
  });
  return { ...dump, projects, tasks };
}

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
    // The kept project's own rows first, before the renaming below makes them look alike: `firstOfEachKey` then keeps
    // its automatic pauses over those of the projects it takes in, whatever order the rows came in.
    const keptFirst = <R extends BackupRow>(rows: R[], idOf: (row: R) => unknown): R[] =>
      rows.toSorted((a, b) => Number(into.has(String(idOf(a)))) - Number(into.has(String(idOf(b)))));
    // The switches of a project taken in go: the kept project's own decide, or the board's as it inherits them. One
    // switched on there would turn on Sail here for the kept project's tasks too.
    next.sail_settings = next.sail_settings.filter((r) => r.scope_kind !== "project" || !into.has(String(r.scope_id)));
    if (more.tables.sail_auto_pauses) {
      more.tables.sail_auto_pauses = keptFirst(more.tables.sail_auto_pauses, (r) => r.project_id);
    }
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
      // Only the kept project's switches are left above; once renamed, a key is still one row.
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
