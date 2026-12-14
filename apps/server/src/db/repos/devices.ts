import type { Device, DeviceKind } from "@repo/contracts";
import type { Sql } from "./sql.ts";

export interface DeviceRecord extends Device {
  secretHash: string;
  /** The install a machine's credential was made for; null for one that takes the first machine that connects. */
  instanceId: string | null;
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
});

/** Typed access to the credentials a cloud server issued, stored hashed. */
export function createDevicesRepo(sql: Sql) {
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
      });
    },
    rename(id: string, name: string): void {
      sql.run("UPDATE devices SET name = ? WHERE id = ?", name, id);
    },
    touch(id: string, at: string): void {
      sql.run("UPDATE devices SET last_used_at = ? WHERE id = ?", at, id);
    },
    clearExpiry(id: string): void {
      sql.run("UPDATE devices SET expires_at = NULL WHERE id = ?", id);
    },
    /** How many rows went. */
    delete(id: string): number {
      return Number(sql.run("DELETE FROM devices WHERE id = ?", id).changes);
    },
    deleteExpired(now: string): void {
      sql.run("DELETE FROM devices WHERE expires_at <= ?", now);
    },
  };
}
