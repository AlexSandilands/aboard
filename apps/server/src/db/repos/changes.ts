import type { Db } from "../database.ts";

/** Where a database was, to ask later what was written since. */
export interface Mark {
  /** Another one once something was written that isn't known to be of certain tasks only. */
  rest: string;
  /** How many writes to tasks' own rows came before. */
  writes: number;
}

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
  quietly: <T>(write: () => T) => T;
  /**
   * The same for what only this task's own summary shows, and no backup has: when a link of it was last checked, say.
   * `mark` has it as a write to the task.
   */
  quietlyFor: <T>(taskId: string, write: () => T) => T;
  /** Null inside a transaction, as the stamp is. */
  mark: () => Mark | null;
  /**
   * A stamp that quiet writes move too, for keeping what they write: another one after any row written, by this
   * connection or another. Said inside a transaction as well, where what is read isn't to be kept: rolling back moves nothing.
   */
  everyRow: () => string;
  /** The tasks that had a row of theirs written since a mark had these `writes`: all there is to know while its `rest` stands. */
  tasksSince: (writes: number) => ReadonlySet<string>;
}

/**
 * Tables with no task in them, written often, that no task's summary is made of. Any other table without one counts as
 * something else that was written, so one left out here only costs time.
 */
export const NOT_IN_SUMMARIES = [
  "activity_watermarks",
  "sail_recurring",
  "sail_work",
  "session_usage_cursor",
  "session_usage_thread",
] as const;

const known = new WeakMap<Db, Changes>();

/** The stamp of a database: one for all who ask, as they have to agree on what was written quietly. */
export function changesIn(db: Db): Changes {
  const there = known.get(db);
  if (there) return there;
  // Every row this connection wrote, by a trigger or a foreign key too, and every commit of another connection.
  const written = db.prepare("SELECT total_changes() AS n");
  const committed = db.prepare("PRAGMA data_version");
  const rows = () => (written.get() as { n: number }).n;
  const version = () => (committed.get() as { data_version: number }).data_version;
  let quiet = 0;
  const writes = followTasks(db);
  const quietly = <T>(write: () => T): T => {
    const [before, already] = [rows(), quiet];
    try {
      return writes.unseen(write);
    } finally {
      // Those of a quiet write within this one are counted already.
      quiet = already + rows() - before;
    }
  };
  const mark = (): Mark | null => {
    if (db.isTransaction) return null;
    writes.start();
    // Each row the triggers told of is one of `rows`: what is left over was written where they don't reach. A statement
    // that failed was told of and isn't one, so that alone could come back to what it was: `others` only ever grows.
    return { rest: `${writes.others()}.${rows() - quiet - writes.told()}.${version()}`, writes: writes.last() };
  };
  const changes: Changes = Object.assign(() => (db.isTransaction ? null : `${rows() - quiet}.${version()}`), {
    quietly,
    quietlyFor<T>(taskId: string, write: () => T): T {
      try {
        return quietly(write);
      } finally {
        writes.touch(taskId);
      }
    },
    mark,
    everyRow: () => `${rows()}.${version()}`,
    tasksSince: writes.since,
  });
  known.set(db, changes);
  return changes;
}

/**
 * Hears of every write to a task's own rows, with the task, through temporary triggers: they are this connection's alone
 * and never in the file. A row that REPLACE takes away has no trigger, so what a summary shows is never written with it.
 */
function followTasks(db: Db) {
  const lastWrite = new Map<string, number>();
  let last = 0;
  let told = 0;
  let others = 0;
  let quiet = 0;
  let started = false;
  const touch = (taskId: string) => lastWrite.set(taskId, (last += 1));
  return {
    touch,
    last: () => last,
    told: () => told,
    /** How many rows were written that are no task's, but for those of `NOT_IN_SUMMARIES`. */
    others: () => others,
    since: (from: number) => new Set([...lastWrite].flatMap(([id, at]) => (at > from ? [id] : []))),
    /** Runs writes nobody is to hear of. */
    unseen<T>(write: () => T): T {
      quiet += 1;
      try {
        return write();
      } finally {
        quiet -= 1;
      }
    },
    /** From the first time somebody asks: most databases a test opens are never asked. */
    start() {
      if (started) return;
      // An archived board's connection writes nothing, and takes no trigger. It may be restored, so asked each time.
      if ((db.prepare("PRAGMA query_only").get() as { query_only: number }).query_only === 1) return;
      started = true;
      db.function("task_row_written", { varargs: true }, (...ids) => {
        if (quiet > 0) return null;
        told += 1;
        // A write that is rolled back is told of too, which only has the task read again.
        for (const id of ids) if (typeof id === "string") touch(id);
        return null;
      });
      db.function("other_row_written", () => {
        if (quiet > 0) return null;
        told += 1;
        others += 1;
        return null;
      });
      const tables = (
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
          .all() as Array<{ name: string }>
      ).map((t) => t.name);
      const follow = (table: string, columns: readonly string[], tell = "task_row_written") => {
        const ids = (row: "OLD" | "NEW") => columns.map((column) => `${row}.${column}`);
        for (const [event, args] of [
          ["INSERT", ids("NEW")],
          ["UPDATE", [...ids("OLD"), ...ids("NEW")]],
          ["DELETE", ids("OLD")],
        ] as const)
          db.exec(
            `CREATE TEMP TRIGGER "${table}_${event.toLowerCase()}_told" AFTER ${event} ON main."${table}"
             BEGIN SELECT ${tell}(${args.join(", ")}); END`,
          );
      };
      for (const table of tables) {
        const columns = (db.prepare(`PRAGMA main.table_info("${table}")`).all() as Array<{ name: string }>).map(
          (column) => column.name,
        );
        if (table === "tasks") follow(table, ["id", "parent_id"]);
        else if (table === "task_relations") follow(table, ["blocker_id", "blocked_id"]);
        else if (columns.includes("task_id")) follow(table, ["task_id"]);
        else if ((NOT_IN_SUMMARIES as readonly string[]).includes(table)) follow(table, []);
        else follow(table, [], "other_row_written");
      }
    },
  };
}
