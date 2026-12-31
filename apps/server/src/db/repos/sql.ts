import type { SQLInputValue, StatementSync } from "node:sqlite";
import { onRollback, type Db } from "../database.ts";

export type Row = Record<string, SQLInputValue>;

/** Prepared-statement helpers bound to one database (statements are cached by SQL text). */
export function createSql(db: Db) {
  const cache = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };
  return {
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller declares the row shape (a cast at the SQLite boundary)
    all: <T>(sql: string, ...params: SQLInputValue[]) => prepare(sql).all(...params) as unknown as T[],
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller declares the row shape (a cast at the SQLite boundary)
    get: <T>(sql: string, ...params: SQLInputValue[]) => prepare(sql).get(...params) as unknown as T | undefined,
    run: (sql: string, ...params: SQLInputValue[]) => prepare(sql).run(...params),
    inTransaction: (): boolean => db.isTransaction,
    /** Undoes `undo` if the write this runs in rolls back (`onRollback`). */
    onRollback: (undo: () => void) => onRollback(db, undo),
    insert(table: string, row: Row): void {
      const cols = Object.keys(row);
      prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
        ...Object.values(row),
      );
    },
    /** Updates every column of `row` (except id) on the row with the same id. */
    update(table: string, row: Row & { id: string }): void {
      const cols = Object.keys(row).filter((c) => c !== "id");
      prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(
        ...cols.map((c) => row[c] ?? null),
        row.id,
      );
    },
  };
}
export type Sql = ReturnType<typeof createSql>;

/**
 * SQL that is true unless the task with id `column` is in the trash (task-lifecycle.md#deleting), for queries over
 * task-owned rows that don't join tasks. A NULL `column` (a row with no task) counts as live.
 */
export const liveTask = (column: string): string =>
  `NOT EXISTS (SELECT 1 FROM tasks trashed WHERE trashed.id = ${column} AND trashed.deleted_at IS NOT NULL)`;

/** Binds a string list for `IN (SELECT value FROM json_each(?))`. */
export const jsonList = (ids: readonly string[]): string => JSON.stringify(ids);
