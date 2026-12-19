import type { ProjectFolder, ProjectFolderState } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface ProjectFolderRow {
  project_id: string;
  machine_id: string;
  path: string;
  remote: string | null;
  state: string;
  seen_at: string | null;
}

const toFolder = (r: ProjectFolderRow): ProjectFolder => ({
  projectId: r.project_id,
  machineId: r.machine_id,
  path: r.path,
  remote: r.remote,
  state: r.state === "missing" ? "missing" : "ready",
  seenAt: r.seen_at,
});

/** Typed access to project_folders: Cortex's map of each project's folder on each machine. */
export function createProjectFoldersRepo(sql: Sql) {
  return {
    forProject(projectId: string): ProjectFolder[] {
      return sql
        .all<ProjectFolderRow>("SELECT * FROM project_folders WHERE project_id = ? ORDER BY machine_id", projectId)
        .map(toFolder);
    },
    forMachine(machineId: string): ProjectFolder[] {
      return sql
        .all<ProjectFolderRow>("SELECT * FROM project_folders WHERE machine_id = ? ORDER BY project_id", machineId)
        .map(toFolder);
    },
    get(projectId: string, machineId: string): ProjectFolder | null {
      const row = sql.get<ProjectFolderRow>(
        "SELECT * FROM project_folders WHERE project_id = ? AND machine_id = ?",
        projectId,
        machineId,
      );
      return row ? toFolder(row) : null;
    },
    put(folder: ProjectFolder): void {
      sql.run(
        `INSERT INTO project_folders (project_id, machine_id, path, remote, state, seen_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, machine_id) DO UPDATE SET
           path = excluded.path, remote = excluded.remote, state = excluded.state, seen_at = excluded.seen_at`,
        folder.projectId,
        folder.machineId,
        folder.path,
        folder.remote,
        folder.state satisfies ProjectFolderState,
        folder.seenAt,
      );
    },
    setRemote(projectId: string, machineId: string, remote: string | null): void {
      sql.run(
        "UPDATE project_folders SET remote = ? WHERE project_id = ? AND machine_id = ?",
        remote,
        projectId,
        machineId,
      );
    },
    delete(projectId: string, machineId: string): void {
      sql.run("DELETE FROM project_folders WHERE project_id = ? AND machine_id = ?", projectId, machineId);
    },
    /** Drops the project's rows on every machine but `machineId`. */
    keepOnly(projectId: string, machineId: string): void {
      sql.run("DELETE FROM project_folders WHERE project_id = ? AND machine_id <> ?", projectId, machineId);
    },
  };
}
