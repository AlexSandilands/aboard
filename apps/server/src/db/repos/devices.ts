import { MachineTrust, type Device, type DeviceKind } from "@repo/contracts";
import type { Sql } from "./sql.ts";

export interface DeviceRecord extends Device {
  secretHash: string;
  /** The install a machine's credential was made for; null for one that takes the first machine that connects. */
  instanceId: string | null;
  /** The board a machine's credential was made for; null for the other kinds, and in a board's own table, where it goes without saying. */
  boardId: string | null;
  /** A machine's credential's: how far the owner trusts its agents (ADR 0046). `ask` for every other kind. */
  trust: MachineTrust;
  /** A machine's credential a join code gave: the one the join proved the install has, which this may replace. */
  replaces: string | null;
}

interface DeviceRow {
  id: string;
  kind: DeviceKind;
  name: string;
  secret_hash: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  instance_id: string | null;
  /** Only in the server's table (db/serverDatabase.ts). */
  board_id?: string | null;
  trust: string;
  replaces: string | null;
}

const recordOf = (r: DeviceRow): DeviceRecord => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  secretHash: r.secret_hash,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  expiresAt: r.expires_at,
  instanceId: r.instance_id,
  boardId: r.board_id ?? null,
  // Read as `ask` unless it is one this version knows: a level it can't read gives nothing.
  trust: MachineTrust.safeParse(r.trust).data ?? "ask",
  replaces: r.replaces,
});

/**
 * Typed access to the credentials a server issued, stored hashed. They are in the server's own database, and a copy of
 * them in the first board's, for a version from before there was one (boards/mirror.ts): `inServer` says which this is.
 */
export function createDevicesRepo(sql: Sql, { inServer = false }: { inServer?: boolean } = {}) {
  return {
    list(): DeviceRecord[] {
      return sql.all<DeviceRow>("SELECT * FROM devices ORDER BY created_at, rowid").map(recordOf);
    },
    get(id: string): DeviceRecord | null {
      const row = sql.get<DeviceRow>("SELECT * FROM devices WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    add(d: DeviceRecord): void {
      sql.insert("devices", {
        id: d.id,
        kind: d.kind,
        name: d.name,
        secret_hash: d.secretHash,
        created_at: d.createdAt,
        last_used_at: d.lastUsedAt,
        expires_at: d.expiresAt,
        instance_id: d.instanceId,
        trust: d.trust,
        replaces: d.replaces,
        ...(inServer ? { board_id: d.boardId } : {}),
      });
    },
    rename(id: string, name: string): void {
      sql.run("UPDATE devices SET name = ? WHERE id = ?", name, id);
    },
    setTrust(id: string, trust: MachineTrust): void {
      sql.run("UPDATE devices SET trust = ? WHERE id = ?", trust, id);
    },
    touch(id: string, at: string): void {
      sql.run("UPDATE devices SET last_used_at = ? WHERE id = ?", at, id);
    },
    clearExpiry(id: string): void {
      sql.run("UPDATE devices SET expires_at = NULL WHERE id = ?", id);
    },
    /** Every credential a board's machines have, as the board goes. */
    deleteOfBoard(boardId: string): void {
      sql.run("DELETE FROM devices WHERE board_id = ?", boardId);
    },
    /** The machines' credentials of a board that goes, which work for the server's other boards too (ADR 0038). */
    moveOfBoard(from: string, to: string): void {
      sql.run("UPDATE devices SET board_id = ? WHERE board_id = ?", to, from);
    },
    /** The owner lowered a machine's trust to `level` at `at`. Kept in the server's database only. */
    addLowering(id: string, level: MachineTrust, at: string): void {
      if (inServer) sql.insert("trust_lowerings", { device_id: id, level, at });
    },
    /** The number of the last lowering of any machine's trust, 0 before the first. */
    lastLowering(): number {
      if (!inServer) return 0;
      const row = sql.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'trust_lowerings'");
      return row?.seq ?? 0;
    },
    /** The levels a machine's trust was lowered to after the lowering numbered `seq`. */
    loweredAfter(id: string, seq: number): MachineTrust[] {
      if (!inServer) return [];
      return sql
        .all<{ level: string }>("SELECT level FROM trust_lowerings WHERE device_id = ? AND seq > ?", id, seq)
        .map((r) => MachineTrust.safeParse(r.level).data ?? "ask");
    },
    /** How many rows went. */
    delete(id: string): number {
      if (inServer) sql.run("DELETE FROM trust_lowerings WHERE device_id = ?", id);
      return Number(sql.run("DELETE FROM devices WHERE id = ?", id).changes);
    },
    deleteExpired(now: string): void {
      sql.run("DELETE FROM devices WHERE expires_at <= ?", now);
    },
  };
}
export type DevicesRepo = ReturnType<typeof createDevicesRepo>;
