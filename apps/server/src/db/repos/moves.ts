import type { MoveDirection } from "@repo/contracts";
import type { Sql } from "./sql.ts";

/** A move of a board, as one end keeps it (ADR 0037). What each end keeps beside the columns is its own, in `data`. */
export interface MoveRecord {
  id: string;
  side: "computer" | "cortex";
  direction: MoveDirection;
  state: string;
  /** The board of this server that leaves. */
  boardId: string | null;
  /** The board being built here, not on the list until the move is committed. */
  newBoardId: string | null;
  keyHash: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface MoveRow {
  id: string;
  side: MoveRecord["side"];
  direction: MoveDirection;
  state: string;
  board_id: string | null;
  new_board_id: string | null;
  key_hash: string | null;
  data_json: string;
  created_at: string;
  updated_at: string;
}

const recordOf = (r: MoveRow): MoveRecord => ({
  id: r.id,
  side: r.side,
  direction: r.direction,
  state: r.state,
  boardId: r.board_id,
  newBoardId: r.new_board_id,
  keyHash: r.key_hash,
  data: JSON.parse(r.data_json) as Record<string, unknown>,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Typed access to the moves in the server's database. */
export function createMovesRepo(sql: Sql) {
  return {
    get(id: string): MoveRecord | null {
      const row = sql.get<MoveRow>("SELECT * FROM moves WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    byKeyHash(hash: string): MoveRecord | null {
      const row = sql.get<MoveRow>("SELECT * FROM moves WHERE key_hash = ?", hash);
      return row ? recordOf(row) : null;
    },
    /** Newest first. */
    all(side: MoveRecord["side"]): MoveRecord[] {
      return sql
        .all<MoveRow>("SELECT * FROM moves WHERE side = ? ORDER BY created_at DESC, rowid DESC", side)
        .map(recordOf);
    },
    put(move: MoveRecord): void {
      sql.run("DELETE FROM moves WHERE id = ?", move.id);
      sql.insert("moves", {
        id: move.id,
        side: move.side,
        direction: move.direction,
        state: move.state,
        board_id: move.boardId,
        new_board_id: move.newBoardId,
        key_hash: move.keyHash,
        data_json: JSON.stringify(move.data),
        created_at: move.createdAt,
        updated_at: move.updatedAt,
      });
    },
    delete(id: string): void {
      sql.run("DELETE FROM moves WHERE id = ?", id);
    },
  };
}
export type MovesRepo = ReturnType<typeof createMovesRepo>;
