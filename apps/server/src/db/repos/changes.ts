import type { Db } from "../database.ts";

/**
 * A stamp that is another one after every change to the database, for keeping what was read until something changes.
 * Null inside a transaction: what is read there may be rolled back, which gives no new stamp.
 */
export function createChanges(db: Db): () => string | null {
  // Every row this connection wrote, by a trigger or a foreign key too, and every commit of another connection.
  const written = db.prepare("SELECT total_changes() AS n");
  const committed = db.prepare("PRAGMA data_version");
  return () => {
    if (db.isTransaction) return null;
    const { n } = written.get() as { n: number };
    const { data_version: version } = committed.get() as { data_version: number };
    return `${n}.${version}`;
  };
}
