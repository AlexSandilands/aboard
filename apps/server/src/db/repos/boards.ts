import { BoardMove } from "@repo/contracts";
import type { Sql } from "./sql.ts";

/** A board as the server lists it. Where it is follows from `first` and the id (boards/folders.ts). */
export interface BoardRecord {
  id: string;
  name: string;
  color: number;
  createdAt: string;
  lastUsedAt: string | null;
  archivedAt: string | null;
  /** The board the server had before it could hold several, whose files are in the data dir itself. */
  first: boolean;
  /** Where a move of the server took it (ADR 0043); null for a board that never moved, or was turned back on. */
  moved?: BoardMove | null;
}

/** A board that is gone, with what of it is still to be removed. */
export interface DeletedBoard {
  id: string;
  first: boolean;
  deletedAt: string;
  /** What of its files couldn't be removed, by name in its folder: none once all are gone, null until that was tried. */
  filesLeft: string[] | null;
  copiesGone: boolean;
}

interface BoardRow {
  id: string;
  name: string;
  color: number;
  created_at: string;
  last_used_at: string | null;
  archived_at: string | null;
  is_first: number;
  moved_json?: string | null;
}

interface DeletedRow {
  id: string;
  was_first: number;
  deleted_at: string;
  files_left: string | null;
  copies_gone: number;
}

const recordOf = (r: BoardRow): BoardRecord => ({
  id: r.id,
  name: r.name,
  color: r.color,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  archivedAt: r.archived_at,
  first: r.is_first === 1,
  moved: r.moved_json ? (BoardMove.safeParse(JSON.parse(r.moved_json)).data ?? null) : null,
});

/** Typed access to the server's list of boards. */
export function createBoardsRepo(sql: Sql) {
  return {
    /** Oldest first, the first board before any made in the same moment. */
    all(): BoardRecord[] {
      return sql.all<BoardRow>("SELECT * FROM boards ORDER BY is_first DESC, created_at, rowid").map(recordOf);
    },
    get(id: string): BoardRecord | null {
      const row = sql.get<BoardRow>("SELECT * FROM boards WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    add(b: BoardRecord): void {
      sql.insert("boards", {
        id: b.id,
        name: b.name,
        color: b.color,
        created_at: b.createdAt,
        last_used_at: b.lastUsedAt,
        archived_at: b.archivedAt,
        is_first: b.first ? 1 : 0,
      });
    },
    /** Takes back one that was never a board: making it failed. */
    forget(id: string): void {
      sql.run("DELETE FROM boards WHERE id = ?", id);
    },
    update(id: string, { name, color }: { name: string; color: number }): void {
      sql.run("UPDATE boards SET name = ?, color = ? WHERE id = ?", name, color, id);
    },
    touch(id: string, at: string): void {
      sql.run("UPDATE boards SET last_used_at = ? WHERE id = ?", at, id);
    },
    setArchived(id: string, at: string | null): void {
      sql.run("UPDATE boards SET archived_at = ? WHERE id = ?", at, id);
    },
    setMoved(id: string, moved: BoardMove | null): void {
      sql.run("UPDATE boards SET moved_json = ? WHERE id = ?", moved ? JSON.stringify(moved) : null, id);
    },
    /** Takes it off the list and notes what is left to remove. */
    delete(board: BoardRecord, at: string): void {
      sql.run("DELETE FROM boards WHERE id = ?", board.id);
      sql.insert("deleted_boards", { id: board.id, was_first: board.first ? 1 : 0, deleted_at: at });
    },
    deleted(): DeletedBoard[] {
      return sql.all<DeletedRow>("SELECT * FROM deleted_boards ORDER BY deleted_at").map((r) => ({
        id: r.id,
        first: r.was_first === 1,
        deletedAt: r.deleted_at,
        filesLeft: r.files_left === null ? null : (JSON.parse(r.files_left) as string[]),
        copiesGone: r.copies_gone === 1,
      }));
    },
    setFilesLeft(id: string, names: readonly string[]): void {
      sql.run("UPDATE deleted_boards SET files_left = ? WHERE id = ?", JSON.stringify(names), id);
    },
    copiesGone(id: string): void {
      sql.run("UPDATE deleted_boards SET copies_gone = 1 WHERE id = ?", id);
    },
  };
}
export type BoardsRepo = ReturnType<typeof createBoardsRepo>;
