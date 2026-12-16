import type { Sql } from "./sql.ts";

/**
 * A move of the whole server, as one end keeps it (ADR 0043): `from` on the Cortex that leaves, `to` on the one that
 * receives. What each end keeps beside the columns is its own, in `data`.
 */
export interface ServerMoveRecord {
  id: string;
  side: "from" | "to";
  state: string;
  keyHash: string | null;
  returnKeyHash: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface ServerMoveRow {
  id: string;
  side: ServerMoveRecord["side"];
  state: string;
  key_hash: string | null;
  return_key_hash: string | null;
  data_json: string;
  created_at: string;
  updated_at: string;
}

const recordOf = (r: ServerMoveRow): ServerMoveRecord => ({
  id: r.id,
  side: r.side,
  state: r.state,
  keyHash: r.key_hash,
  returnKeyHash: r.return_key_hash,
  data: JSON.parse(r.data_json) as Record<string, unknown>,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Typed access to the server moves in the server's database. */
export function createServerMovesRepo(sql: Sql) {
  return {
    get(id: string): ServerMoveRecord | null {
      const row = sql.get<ServerMoveRow>("SELECT * FROM server_moves WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    byKeyHash(hash: string): ServerMoveRecord | null {
      const row = sql.get<ServerMoveRow>("SELECT * FROM server_moves WHERE key_hash = ?", hash);
      return row ? recordOf(row) : null;
    },
    byReturnKeyHash(hash: string): ServerMoveRecord | null {
      const row = sql.get<ServerMoveRow>("SELECT * FROM server_moves WHERE return_key_hash = ?", hash);
      return row ? recordOf(row) : null;
    },
    /** Newest first. */
    all(side: ServerMoveRecord["side"]): ServerMoveRecord[] {
      return sql
        .all<ServerMoveRow>("SELECT * FROM server_moves WHERE side = ? ORDER BY created_at DESC, rowid DESC", side)
        .map(recordOf);
    },
    put(move: ServerMoveRecord): void {
      sql.run("DELETE FROM server_moves WHERE id = ?", move.id);
      sql.insert("server_moves", {
        id: move.id,
        side: move.side,
        state: move.state,
        key_hash: move.keyHash,
        return_key_hash: move.returnKeyHash,
        data_json: JSON.stringify(move.data),
        created_at: move.createdAt,
        updated_at: move.updatedAt,
      });
    },
    delete(id: string): void {
      sql.run("DELETE FROM server_moves WHERE id = ?", id);
    },
    clear(): void {
      sql.run("DELETE FROM server_moves");
    },
  };
}
export type ServerMovesRepo = ReturnType<typeof createServerMovesRepo>;
