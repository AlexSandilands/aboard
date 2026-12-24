import type { BackupRow } from "@repo/contracts";
import type { Db } from "../../db/database.ts";
import { AppError } from "../../errors.ts";

/** Inserts `row` into `table`, checking its keys against the table's columns (they go into the SQL). */
export function insertRows(db: Db, table: string, rows: readonly BackupRow[]): void {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  const statements = new Map<string, ReturnType<Db["prepare"]>>();
  for (const row of rows) {
    const keys = Object.keys(row);
    const unknown = keys.find((k) => !columns.has(k));
    if (unknown) throw new AppError("VALIDATION", `Backup has an unknown column ${table}.${unknown}`);
    const sql = `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      statements.set(sql, stmt);
    }
    stmt.run(...Object.values(row));
  }
}
