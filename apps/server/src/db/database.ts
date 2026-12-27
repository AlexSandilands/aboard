import { existsSync, readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CODE_MIGRATIONS } from "./codeMigrations.ts";

export type Db = DatabaseSync;

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/**
 * Opens (or creates) the database at `path` (":memory:" for tests) and applies pending migrations, or only those
 * up to and including `migrateTo` (a restore loads a backup at the schema it was taken at). One that can't be read is
 * closed again: left open, Windows wouldn't let its file be replaced or removed.
 */
export function openDatabase(path: string, options: { migrateTo?: string } = {}): Db {
  const db = new DatabaseSync(path);
  try {
    prepare(db, path, options.migrateTo);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function prepare(db: Db, path: string, migrateTo?: string): void {
  if (path === ":memory:" && migrateTo === undefined && canSnapshot(db)) {
    // Tests open thousands of these, and running every migration costs ~40 ms each (several times that on
    // Windows CI), so the first one is migrated and later ones start from a copy of it.
    if (migratedSnapshot) db.deserialize(migratedSnapshot);
    configure(db);
    if (!migratedSnapshot) {
      migrate(db);
      migratedSnapshot = db.serialize();
    }
    return;
  }
  configure(db);
  migrate(db, migrateTo);
}

/** A fully migrated empty in-memory database, copied into each later `openDatabase(":memory:")`. */
let migratedSnapshot: Uint8Array | undefined;

/** serialize() and deserialize() arrived in Node 24.16. */
function canSnapshot(db: Db): boolean {
  return typeof db.serialize === "function" && typeof db.deserialize === "function";
}

/**
 * FULL syncs the WAL on every commit, so a commit survives a power cut. A machine's change log depends on that: the
 * runner serves an entry right after committing it, and a board that applied it skips any entry with that id again.
 */
let commitSync: "FULL" | "NORMAL" = "FULL";

/**
 * For the test suite only: NORMAL skips the per-commit fsync (several seconds a file on Windows CI). Under WAL a crash
 * still can't corrupt the database; only a power cut can lose the last commits, which no test has.
 */
export function skipCommitSync(): void {
  commitSync = "NORMAL";
}

/**
 * How much of the file a connection keeps in memory, in kB; SQLite's own default is 2 MB. On two boards of 37 MB, 4 MB
 * reads a third as much from the files at rest, for 4 MB of memory in all; 8 MB a tenth, for 12.
 */
const CACHE_KB = 4_096;

export function configure(db: Db): void {
  db.exec(
    `PRAGMA journal_mode = WAL; PRAGMA synchronous = ${commitSync}; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -${CACHE_KB};`,
  );
}

let migrationFiles: string[] | undefined;
const migrationSql = new Map<string, string>();

/** Migration file names in the order they apply. */
export function migrationNames(): string[] {
  migrationFiles ??= [
    ...readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")),
    ...Object.keys(CODE_MIGRATIONS),
  ].sort();
  return [...migrationFiles];
}

function readMigration(file: string): string {
  let sql = migrationSql.get(file);
  if (sql === undefined) {
    sql = readFileSync(MIGRATIONS_DIR + file, "utf8");
    migrationSql.set(file, sql);
  }
  return sql;
}

/** The last migration applied: the schema version a backup records. */
export function schemaVersion(db: Db): string {
  const row = db.prepare("SELECT max(name) AS name FROM migrations").get() as { name: string | null };
  if (!row.name) throw new Error("The database has no migrations applied");
  return row.name;
}

/**
 * The migrations applied to the database at `path` that this build doesn't have: a newer one used it last. Reads it and
 * changes nothing; none for a database that doesn't exist yet.
 */
export function unknownMigrations(path: string): string[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migrations'").get()) return [];
    const known = new Set(migrationNames());
    const applied = db.prepare("SELECT name FROM migrations").all() as Array<{ name: string }>;
    return applied.map((row) => row.name).filter((name) => !known.has(name));
  } finally {
    db.close();
  }
}

/** Applies pending migrations, or those up to and including `upTo`. */
export function migrate(db: Db, upTo?: string): void {
  const files = migrationNames();
  if (upTo !== undefined && !files.includes(upTo)) throw new Error(`Unknown schema version ${upTo}`);
  db.exec("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set(
    (db.prepare("SELECT name FROM migrations").all() as Array<{ name: string }>).map((r) => r.name),
  );
  for (const file of files) {
    if (upTo !== undefined && file > upTo) break;
    if (applied.has(file)) continue;
    const code = CODE_MIGRATIONS[file];
    const sql = code ? "" : readMigration(file);
    // Rebuilding a table (SQLite's 12-step ALTER) drops it, which with foreign keys on would cascade-delete
    // every child row. Such a migration marks itself and runs with them off; the pragma is a no-op inside a
    // transaction, so it is set around it, and foreign_key_check stands in for the checks we skipped.
    const foreignKeysOff = sql.startsWith(FOREIGN_KEYS_OFF);
    if (foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF");
    try {
      transaction(db, () => {
        if (code) code(db);
        else db.exec(sql);
        if (foreignKeysOff) {
          const broken = db.prepare("PRAGMA foreign_key_check").all();
          if (broken.length > 0)
            throw new Error(`${file} broke ${broken.length} foreign key(s): ${JSON.stringify(broken)}`);
        }
        db.prepare("INSERT INTO migrations (name, applied_at) VALUES (?, ?)").run(file, new Date().toISOString());
      });
    } finally {
      if (foreignKeysOff) db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

/** First line of a migration that must run with foreign keys off. */
const FOREIGN_KEYS_OFF = "-- migrate: foreign_keys off";

/**
 * How deep each database is in nested transactions. Per database: Cortex and its runner have several in one process
 * (localRunner.ts), and a write to one must never think it is inside another's transaction.
 */
const depths = new WeakMap<Db, number>();
/**
 * What to undo outside the database if the write open on it rolls back, in the order registered. Only a write
 * (`transaction`) has a list: a read commits nothing that could be undone.
 */
const undos = new WeakMap<Db, Array<() => void>>();

/**
 * Undoes `undo` if the write open on `db` rolls back: for state kept beside the database (in memory) that a write
 * changes. Outside a write there is nothing to roll back, so it is never run. `undo` must be synchronous: it runs before
 * the write's error is thrown on, and nothing waits for it.
 */
export function onRollback(db: Db, undo: () => void): void {
  undos.get(db)?.push(undo);
}

/** What was thrown, as text, even when it can't be made a string itself (a row has no prototype, so no toString). */
function describeThrown(thrown: unknown): string {
  // Each way of reading it may run the thrower's code (a getter, a toString), which may throw again.
  try {
    return String(thrown instanceof Error ? (thrown.message as unknown) : thrown);
  } catch {
    return "a value that can't be described";
  }
}

/** A write somebody opened by hand, to end when another database's does. */
export interface OpenTransaction {
  /** Throws when it can't, and then `rollback` is still to be called. */
  commit(): void;
  /** Runs what `onRollback` registered; does nothing once it has ended. */
  rollback(): void;
}

/**
 * Opens a write on `db` for the caller to end: `transaction` does it around a function, and a board's write that touches
 * what every board shares does it on the server's database, to commit it right after its own (services/core.ts). One
 * open already is joined, and ends as that one does.
 */
export function openTransaction(db: Db): OpenTransaction {
  if ((depths.get(db) ?? 0) > 0) return { commit: () => {}, rollback: () => {} };
  db.exec("BEGIN IMMEDIATE");
  depths.set(db, 1);
  undos.set(db, []);
  let ended = false;
  const end = () => {
    ended = true;
    depths.delete(db);
    undos.delete(db);
  };
  return {
    commit() {
      db.exec("COMMIT");
      end();
    },
    rollback() {
      if (ended) return;
      const undoing = undos.get(db) ?? [];
      // The write is over: an undo that writes starts a write of its own rather than joining one that is gone.
      end();
      // SQLite may have rolled back by itself already (a full disk): rolling back again would throw over the cause.
      if (db.isTransaction) db.exec("ROLLBACK");
      // Latest first, so each puts back what was there before it; one that fails leaves the others to run.
      for (const undo of undoing.reverse()) {
        try {
          undo();
        } catch (failed) {
          console.warn(`[db] couldn't undo what a rolled-back write changed: ${describeThrown(failed)}`);
        }
      }
    },
  };
}

/** Runs `fn` in a transaction. Nested calls join the outer transaction. */
export function transaction<T>(db: Db, fn: () => T): T {
  if ((depths.get(db) ?? 0) > 0) return fn();
  const open = openTransaction(db);
  try {
    const result = fn();
    open.commit();
    return result;
  } catch (error) {
    open.rollback();
    throw error;
  }
}

/**
 * Runs `fn` reading one snapshot of the database, without taking the write lock: an archived board's database takes no
 * writes, `BEGIN IMMEDIATE` included.
 */
export function readTransaction<T>(db: Db, fn: () => T): T {
  if ((depths.get(db) ?? 0) > 0) return fn();
  db.exec("BEGIN");
  depths.set(db, 1);
  try {
    return fn();
  } finally {
    depths.delete(db);
    db.exec("COMMIT");
  }
}

/**
 * Another connection to the database file at `path` that sees it as it is now, whatever is written meanwhile, until it is
 * closed. Reads only. Close it soon: the write-ahead log can't be cut short while it is open.
 */
export function openSnapshot(path: string): Db {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");
    // SQLite picks the moment at the first read, not at BEGIN.
    db.prepare("SELECT count(*) FROM sqlite_master").get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller declares the stored JSON shape (a cast at the DB boundary)
export function parseJson<T>(value: unknown): T | null {
  if (typeof value !== "string" || value === "") return null;
  return JSON.parse(value) as T;
}
