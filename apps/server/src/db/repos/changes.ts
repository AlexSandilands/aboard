import type { Db } from "../database.ts";

export interface Changes {
  /**
   * A stamp that is another one after every change to the database, for keeping what was read until something changes.
   * Null inside a transaction: what is read there may be rolled back, which gives no new stamp.
   */
  (): string | null;
  /**
   * Runs writes that leave the stamp as it is. Only for what nothing kept under the stamp shows, neither a task's summary
   * nor a backup: when a machine was last heard of, say, which is written every half minute.
   */
  quietly<T>(write: () => T): T;
}

const known = new WeakMap<Db, Changes>();

/** The stamp of a database: one for all who ask, as they have to agree on what was written quietly. */
export function changesIn(db: Db): Changes {
  const there = known.get(db);
  if (there) return there;
  // Every row this connection wrote, by a trigger or a foreign key too, and every commit of another connection.
  const written = db.prepare("SELECT total_changes() AS n");
  const committed = db.prepare("PRAGMA data_version");
  const rows = () => (written.get() as { n: number }).n;
  let quiet = 0;
  const changes: Changes = Object.assign(
    () => {
      if (db.isTransaction) return null;
      const { data_version: version } = committed.get() as { data_version: number };
      return `${rows() - quiet}.${version}`;
    },
    {
      quietly<T>(write: () => T): T {
        const before = rows();
        try {
          return write();
        } finally {
          quiet += rows() - before;
        }
      },
    },
  );
  known.set(db, changes);
  return changes;
}
