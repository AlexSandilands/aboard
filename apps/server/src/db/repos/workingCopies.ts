import type { StoredChangeLogEntry } from "@repo/contracts";
import { parseJson } from "../database.ts";
import type { Sql } from "./sql.ts";

interface LogRow {
  id: number;
  version: number;
  kind: string;
  task_id: string;
  at: string;
  payload_json: string;
}

const toEntry = (r: LogRow): StoredChangeLogEntry => ({
  id: r.id,
  version: r.version,
  kind: r.kind,
  taskId: r.task_id,
  at: r.at,
  payload: parseJson<unknown>(r.payload_json),
});

/** What maps one of a runner's projects to the board's. */
export interface CopiedProjectRecord {
  projectId: string;
  /** The board's id for the project; null for one made on the runner that the board hasn't named. */
  boardId: string | null;
  remote: string | null;
  remoteUrl: string | null;
  /** The folder the user chose for it here (ADR 0019), as resolved when chosen; null until they choose one. */
  checkout: string | null;
}

interface ProjectRow {
  project_id: string;
  board_id: string | null;
  remote: string | null;
  remote_url: string | null;
  checkout: string | null;
}

const toProject = (r: ProjectRow): CopiedProjectRecord => ({
  projectId: r.project_id,
  boardId: r.board_id,
  remote: r.remote,
  remoteUrl: r.remote_url,
  checkout: r.checkout,
});

/** Typed access to a runner's change log and what it knows of its board: its projects, and a few values. */
export function createWorkingCopiesRepo(sql: Sql) {
  return {
    append(entry: Omit<StoredChangeLogEntry, "id">): number {
      const result = sql.run(
        "INSERT INTO change_log (version, kind, task_id, at, payload_json) VALUES (?, ?, ?, ?, ?)",
        entry.version,
        entry.kind,
        entry.taskId,
        entry.at,
        JSON.stringify(entry.payload),
      );
      return Number(result.lastInsertRowid);
    },
    /** Entries after `after`, oldest first, at most `limit`. */
    entriesAfter(after: number, limit: number): StoredChangeLogEntry[] {
      return sql.all<LogRow>("SELECT * FROM change_log WHERE id > ? ORDER BY id LIMIT ?", after, limit).map(toEntry);
    },
    /** The id of the newest entry ever written, kept by SQLite even once the entries are dropped. */
    head(): number {
      return sql.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'change_log'")?.seq ?? 0;
    },
    /** Drops what the board has applied. */
    dropThrough(id: number): void {
      sql.run("DELETE FROM change_log WHERE id <= ?", id);
    },

    project(projectId: string): CopiedProjectRecord | null {
      const row = sql.get<ProjectRow>("SELECT * FROM copied_projects WHERE project_id = ?", projectId);
      return row ? toProject(row) : null;
    },
    /** Every project the runner has for the board. */
    allProjects(): CopiedProjectRecord[] {
      return sql.all<ProjectRow>("SELECT * FROM copied_projects").map(toProject);
    },
    /** The runner's project for one of the board's, by the board's id for it, else by its repository. */
    projectFor(boardId: string, remote: string | null): CopiedProjectRecord | null {
      const row =
        sql.get<ProjectRow>("SELECT * FROM copied_projects WHERE board_id = ?", boardId) ??
        (remote ? sql.get<ProjectRow>("SELECT * FROM copied_projects WHERE remote = ?", remote) : undefined);
      return row ? toProject(row) : null;
    },
    /** Maps a project; its checkout is set apart, with setCheckout, and kept here. */
    setProject(record: Omit<CopiedProjectRecord, "checkout">): void {
      sql.run(
        `INSERT INTO copied_projects (project_id, board_id, remote, remote_url) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET board_id = excluded.board_id, remote = excluded.remote,
           remote_url = excluded.remote_url`,
        record.projectId,
        record.boardId,
        record.remote,
        record.remoteUrl,
      );
    },
    setCheckout(projectId: string, checkout: string | null): void {
      sql.run("UPDATE copied_projects SET checkout = ? WHERE project_id = ?", checkout, projectId);
    },
    /** Forgets what maps one of the runner's projects to the board's; the project itself stays. */
    dropProject(projectId: string): void {
      sql.run("DELETE FROM copied_projects WHERE project_id = ?", projectId);
    },

    state(key: string): string | null {
      return sql.get<{ value: string }>("SELECT value FROM runner_state WHERE key = ?", key)?.value ?? null;
    },
    deleteState(key: string): void {
      sql.run("DELETE FROM runner_state WHERE key = ?", key);
    },
    setState(key: string, value: string): void {
      sql.run(
        "INSERT INTO runner_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        value,
      );
    },
  };
}
