import type { Sql } from "./sql.ts";

/** The server's journal of a move of a project between two of its boards (ADR 0040). */
export interface ProjectMoveRecord {
  id: string;
  projectId: string;
  projectTitle: string;
  fromBoard: string;
  toBoard: string;
  intoProjectId: string | null;
  state: "started" | "done" | "undone";
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  project_id: string;
  project_title: string;
  from_board: string;
  to_board: string;
  into_project_id: string | null;
  state: ProjectMoveRecord["state"];
  error: string | null;
  created_at: string;
  updated_at: string;
}

const recordOf = (r: Row): ProjectMoveRecord => ({
  id: r.id,
  projectId: r.project_id,
  projectTitle: r.project_title,
  fromBoard: r.from_board,
  toBoard: r.to_board,
  intoProjectId: r.into_project_id,
  state: r.state,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function createProjectMovesRepo(sql: Sql) {
  return {
    get(id: string): ProjectMoveRecord | null {
      const row = sql.get<Row>("SELECT * FROM project_moves WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    /** Moves that were started and neither done nor undone: a server stopped in the middle of them. Oldest first. */
    open(): ProjectMoveRecord[] {
      return sql
        .all<Row>("SELECT * FROM project_moves WHERE state = 'started' ORDER BY created_at, rowid")
        .map(recordOf);
    },
    /** Moves that went through, the latest last. */
    done(): ProjectMoveRecord[] {
      return sql.all<Row>("SELECT * FROM project_moves WHERE state = 'done' ORDER BY created_at, rowid").map(recordOf);
    },
    add(move: Omit<ProjectMoveRecord, "state" | "error" | "updatedAt">): void {
      sql.run(
        `INSERT INTO project_moves (id, project_id, project_title, from_board, to_board, into_project_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'started', ?, ?)`,
        move.id,
        move.projectId,
        move.projectTitle,
        move.fromBoard,
        move.toBoard,
        move.intoProjectId,
        move.createdAt,
        move.createdAt,
      );
    },
    settle(id: string, state: "done" | "undone", error: string | null, at: string): void {
      sql.run("UPDATE project_moves SET state = ?, error = ?, updated_at = ? WHERE id = ?", state, error, at, id);
    },
  };
}

export type ProjectMovesRepo = ReturnType<typeof createProjectMovesRepo>;
