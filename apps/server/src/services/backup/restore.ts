import { existsSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  BACKUP_FORMAT_VERSION,
  BRAND,
  LEGACY_TABLES,
  MIGRATION_TABLES,
  renamedSettingKey,
  TASK_BUNDLE_TABLES,
  TaskOrigin,
  type BackupRow,
  type BoardDump,
  type MigrationExtras,
  type TaskBundle,
  type TaskLink,
} from "@repo/contracts";
import { migrate, migrationNames, openDatabase, transaction, type Db } from "../../db/database.ts";
import { createHoldsRepo, mergeStopLinks } from "../../db/repos/holds.ts";
import { toLink, type LinkRow } from "../../db/repos/links.ts";
import { createSql } from "../../db/repos/sql.ts";
import { AppError } from "../../errors.ts";
import { currentRequester } from "../requester.ts";
import { EXPORTED_SETTINGS, RETIRED_EXPORTED_SETTINGS, SERVER_COPY_KEY } from "../settings.ts";
import { THIS_COMPUTERS } from "../../boards/copySettings.ts";
import { dumpBoard, dumpMigrationExtras } from "./dump.ts";
import { copyAttachmentFiles } from "./files.ts";
import { insertRows } from "./rows.ts";
import { replaceSharedRows, SHARED_EXPORTED, sharedRowsIn, sharedRowsOf } from "./shared.ts";

/** Restore order: parents before children (foreign keys are deferred anyway, but this reads as the schema does). */
const TABLES = [
  "settings",
  "projects",
  "label_colors",
  "counters",
  // Only a schema from before migration 110 has it: an old dump is loaded at its own and then migrated.
  "task_templates",
  "task_relations",
  "tasks",
  // After tasks: an epic scope points at one.
  "sail_settings",
  // After tasks too: a rule remembers the last task it made.
  "sail_recurring",
  // After sail_settings, so clearing it (whose trigger deletes its switches) comes first.
  "sail_custom",
  "skills",
  "suggestions",
  "task_transfers",
  "applied_transfers",
  "project_moves",
  "moved_tasks",
  ...TASK_BUNDLE_TABLES,
  "logbook_entries",
  // After tasks: a board run's row names its task.
  "session_usage",
  "session_usage_cursor",
  "session_usage_thread",
] as const;
type Table = (typeof TABLES)[number];

const rowsByTable = (dump: BoardDump): Record<Table, BackupRow[]> => ({
  settings: dump.settings.filter(
    (r) => EXPORTED_SETTINGS.has(String(r.key)) || RETIRED_EXPORTED_SETTINGS.has(String(r.key)),
  ),
  projects: dump.projects,
  label_colors: dump.label_colors,
  counters: dump.counters,
  task_templates: dump.task_templates,
  task_relations: dump.task_relations,
  tasks: dump.tasks.map((b) => b.task),
  sail_settings: dump.sail_settings,
  sail_recurring: dump.sail_recurring,
  sail_custom: dump.sail_custom,
  skills: dump.skills,
  suggestions: dump.suggestions,
  task_transfers: dump.task_transfers,
  applied_transfers: dump.applied_transfers,
  project_moves: dump.project_moves,
  moved_tasks: dump.moved_tasks,
  plan_phases: dump.tasks.flatMap((b) => b.plan_phases),
  plan_steps: dump.tasks.flatMap((b) => b.plan_steps),
  task_links: dump.tasks.flatMap((b) => b.task_links),
  task_attachments: dump.tasks.flatMap((b) => b.task_attachments),
  task_labels: dump.tasks.flatMap((b) => b.task_labels),
  task_reviews: dump.tasks.flatMap((b) => b.task_reviews),
  review_findings: dump.tasks.flatMap((b) => b.review_findings),
  attention_dismissals: dump.tasks.flatMap((b) => b.attention_dismissals),
  logbook_entries: dump.logbook_entries,
  session_usage: dump.session_usage,
  session_usage_cursor: dump.session_usage_cursor,
  session_usage_thread: dump.session_usage_thread,
});

/** Rejects dumps this server can't load: another app's, an unknown layout, or a schema newer than ours. */
export function checkManifest(dump: BoardDump): void {
  const { manifest } = dump;
  if (manifest.app !== BRAND.id)
    throw new AppError("VALIDATION", `This backup is from ${manifest.app}, not ${BRAND.id}`);
  if (manifest.format !== BACKUP_FORMAT_VERSION) {
    throw new AppError(
      "VALIDATION",
      `Unsupported backup format ${manifest.format} (this version reads format ${BACKUP_FORMAT_VERSION})`,
    );
  }
  if (!migrationNames().includes(manifest.schemaVersion)) {
    throw new AppError(
      "VALIDATION",
      `This backup is at schema ${manifest.schemaVersion}, which this version doesn't know. Update ${BRAND.name} (backup taken by ${manifest.appVersion}).`,
    );
  }
}

/**
 * Refuses a task whose rows aren't all its own. A dump can come from whoever calls the restore, and a step filed under
 * another task would change that one's plan with nothing said of it, an approved one's included.
 */
export function assertOwnRows(bundle: TaskBundle): void {
  const phases = new Set(bundle.plan_phases.map((p) => p.id));
  const reviews = new Set(bundle.task_reviews.map((r) => r.id));
  const stray =
    TASK_BUNDLE_TABLES.find((table) => bundle[table].some((row) => row.task_id !== bundle.task.id)) ??
    (bundle.plan_steps.some((s) => !phases.has(s.phase_id)) ? "plan_steps" : undefined) ??
    (bundle.review_findings.some((f) => !reviews.has(f.review_id)) ? "review_findings" : undefined);
  if (stray) {
    throw new AppError("VALIDATION", `The backup of "${bundle.task.title}" has ${stray} that belong to another task`);
  }
}

/**
 * The origin of a task this board didn't have: whoever brings it, as any other they make. The dump's own word only counts
 * for what it says the task was made from, which can make it wait and never let it start.
 */
export function broughtBy(bundle: TaskBundle): TaskOrigin {
  let said: unknown = null;
  try {
    said = JSON.parse(String(bundle.task.origin_json ?? "null"));
  } catch {
    // Not a board's own dump: it says nothing.
  }
  const by = currentRequester() ?? { kind: "board" as const, id: null, name: null };
  return { ...by, cameFrom: TaskOrigin.safeParse(said).data?.cameFrom ?? null };
}

/** Tables the dump doesn't hold (notifications, Sail runs) whose rows point at rows the load removed. */
function sweepOrphans(db: Db, restored: ReadonlySet<string>): void {
  // Deleting one orphan can orphan a row that points at it, as a cascade would; a few rounds settle it.
  for (let round = 0; round < 10; round += 1) {
    const broken = db.prepare("PRAGMA foreign_key_check").all() as Array<{ table: string; rowid: number | null }>;
    const others = broken.filter((b) => !restored.has(b.table));
    if (others.length === 0) return;
    for (const { table, rowid } of others) {
      if (rowid === null) throw new AppError("VALIDATION", `Cannot clear ${table} rows left by the restore`);
      db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(rowid);
    }
  }
}

/**
 * Loads the dump into `db`, which must be at the dump's schema version, replacing what is there, in one
 * transaction. Before committing it checks every foreign key and that each table holds the manifest's row count;
 * on any failure nothing is written. `keep` are settings rows to add after the checks (the machine's own).
 *
 * On a live board the caller turns foreign keys off first, so wiping a task doesn't cascade into the tables a dump
 * doesn't hold: a task that comes back keeps its notifications and Sail runs, and only rows left pointing at
 * nothing are removed, as the cascade would have.
 */
export function loadDump(
  db: Db,
  dump: BoardDump,
  keep: readonly BackupRow[] = [],
  extras: MigrationExtras | null = null,
): void {
  const rows = rowsByTable(dump);
  // An older schema lacks later tables (label_colors before 005); a dump taken at it has no rows for them.
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (t) => t.name,
    ),
  );
  // A schema from before the tables were renamed has them under their old names.
  const nameHere = (table: string) => (existing.has(table) ? table : (LEGACY_TABLES[table] ?? table));
  const tables = TABLES.filter((table) => {
    if (existing.has(nameHere(table))) return true;
    if (rows[table].length > 0)
      throw new AppError("VALIDATION", `Backup has ${table} rows, but its schema has no ${table}`);
    return false;
  });
  const restored = new Set<string>(tables.map(nameHere));
  // A migration's rows of the tables a dump leaves out, checked as strictly as the dump's own.
  const extraTables = extras
    ? MIGRATION_TABLES.filter((table) => {
        if (existing.has(table)) return true;
        if ((extras.tables[table] ?? []).length > 0) {
          throw new AppError("VALIDATION", `The migration has ${table} rows, but its schema has no ${table}`);
        }
        return false;
      })
    : [];
  for (const table of extraTables) restored.add(table);
  transaction(db, () => {
    // Rows reference each other in both directions (tasks closed against tasks); check them all at COMMIT.
    db.exec("PRAGMA defer_foreign_keys = ON");
    // A fresh database isn't quite empty: migrations seed some rows (the task number counter).
    for (const table of [...extraTables].reverse()) db.exec(`DELETE FROM ${table}`);
    for (const table of [...tables].reverse()) db.exec(`DELETE FROM ${nameHere(table)}`);
    for (const table of tables) insertRows(db, nameHere(table), rows[table]);
    for (const table of extraTables) insertRows(db, table, extras?.tables[table] ?? []);

    sweepOrphans(db, restored);
    const broken = db.prepare("PRAGMA foreign_key_check").all();
    if (broken.length > 0) {
      throw new AppError("VALIDATION", `The backup has ${broken.length} broken reference(s)`, broken.slice(0, 10));
    }
    for (const [table, expected] of Object.entries(dump.manifest.counts)) {
      if (!restored.has(nameHere(table))) continue;
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${nameHere(table)}`).get() as { n: number };
      if (n !== expected) {
        throw new AppError("VALIDATION", `Restored ${n} ${table} row(s) but the backup's manifest lists ${expected}`);
      }
    }
    for (const table of extraTables) {
      const expected = extras?.tables[table]?.length ?? 0;
      const { n } = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
      if (n !== expected) {
        throw new AppError("VALIDATION", `Restored ${n} ${table} row(s) but the migration has ${expected}`);
      }
    }
    insertRows(db, "settings", keep);
    if (extras) insertRows(db, "settings", migratedSettings(extras));
  });
}

/**
 * The settings of a migration's that a board takes: this computer's own (`THIS_COMPUTERS`), and nothing else whatever
 * the migration says, as they go in beside the board's checked ones.
 */
const migratedSettings = (extras: MigrationExtras): BackupRow[] => {
  const allowed = new Set<string>(THIS_COMPUTERS);
  return extras.settings
    .filter((row) => allowed.has(String(row.key)))
    .map((row) => ({ key: String(row.key), value_json: String(row.value_json) }));
};

/** A migration's dump and extras at this server's schema, upgraded together as `upgradeDump` upgrades a dump. */
export function upgradeMigration(
  dump: BoardDump,
  extras: MigrationExtras,
): { dump: BoardDump; extras: MigrationExtras } {
  checkManifest(dump);
  if (dump.manifest.schemaVersion === migrationNames().at(-1)) return { dump, extras };
  const db = openDatabase(":memory:", { migrateTo: dump.manifest.schemaVersion });
  try {
    loadDump(db, dump, [], { tables: extras.tables, settings: [] });
    migrate(db);
    return { dump: dumpBoard(db), extras: { ...dumpMigrationExtras(db, []), settings: extras.settings } };
  } finally {
    db.close();
  }
}

/** The dump at this server's schema: an older dump is loaded into a scratch database, migrated and dumped again. */
export function upgradeDump(dump: BoardDump): BoardDump {
  checkManifest(dump);
  if (dump.manifest.schemaVersion === migrationNames().at(-1)) return dump;
  const db = openDatabase(":memory:", { migrateTo: dump.manifest.schemaVersion });
  try {
    loadDump(db, dump);
    migrate(db);
    return dumpBoard(db);
  } finally {
    db.close();
  }
}

/** Whether the database at `path` holds a board (any project or task). Unreadable counts as not empty. */
function hasBoard(path: string): boolean {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (t) => t.name,
      ),
    );
    return ["projects", "tasks"].some(
      (t) => tables.has(t) && db!.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get() !== undefined,
    );
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

/** Settings that never go into a dump (the T3 token, the backup setup), read from the database being replaced. */
function machineSettings(path: string): BackupRow[] {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    // They go into a database at the current schema, whatever schema this one is at.
    return (
      (db.prepare("SELECT key, value_json FROM settings ORDER BY key").all() as BackupRow[])
        .map((r) => ({ ...r, key: renamedSettingKey(String(r.key)) }))
        // The copy of the server's devices goes with the file this replaces, so the note of what it held does too.
        .filter((r) => !EXPORTED_SETTINGS.has(r.key) && r.key !== SERVER_COPY_KEY)
    );
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * The fence counts of the board being replaced (fleet.md#the-dispatch-fence), for every task it counted, in the dump
 * or not: a machine keeps the counts it was told to refuse below, so the new file must not count from 0 again. None
 * from a board from before them (migration 104).
 */
function fenceCounts(path: string): BackupRow[] {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return db.prepare("SELECT task_id, seq, stopped_seq FROM task_fences ORDER BY task_id").all() as BackupRow[];
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

const SQLITE_SIDE_FILES = ["", "-wal", "-shm"];

/** Where the board a restore replaces is kept: `<db>.before-restore-<time>`. */
const beforeRestorePath = (dbPath: string, at: Date) =>
  `${dbPath}.before-restore-${at.toISOString().replace(/[:.]/g, "-")}`;

export interface RestoreResult {
  counts: Record<string, number>;
  schemaVersion: string;
  /** Where the database the restore replaced was moved to, if there was one. */
  previousDb: string | null;
  /** Pasted images copied back, and those the backup has rows for but no file (a single-file dump has none). */
  attachments: { copied: number; missing: number };
}

export interface RestoreOptions {
  force?: boolean;
  /** A migration's rows beside the dump, at the dump's schema version. */
  extras?: MigrationExtras | null;
  /** The backup folder the dump was read from, and the data dir's attachments folder to copy its images into. */
  attachments?: { from: string | null; to: string };
}

/**
 * Restores a whole board into the database file at `dbPath`. The dump is loaded into a new file at the dump's
 * schema version, verified, migrated to the latest schema, and only then swapped in; the old file is kept beside
 * it (`.before-restore-<time>`). Refuses to replace a board unless `force` is set. The caller makes sure no server
 * has the database open.
 */
export function restoreBoard(dbPath: string, dump: BoardDump, options: RestoreOptions = {}): RestoreResult {
  checkManifest(dump);
  const exists = existsSync(dbPath);
  if (exists && !options.force && hasBoard(dbPath)) {
    throw new AppError("CONFLICT", `${dbPath} already holds a board. Restore with --force to replace it.`);
  }
  const kept = exists ? machineSettings(dbPath) : [];
  const fences = exists ? fenceCounts(dbPath) : [];

  const tmpPath = `${dbPath}.restoring`;
  const removeTmp = () => {
    for (const suffix of SQLITE_SIDE_FILES) rmSync(tmpPath + suffix, { force: true });
  };
  removeTmp();
  const db = openDatabase(tmpPath, { migrateTo: dump.manifest.schemaVersion });
  try {
    loadDump(db, dump, [], options.extras ?? null);
    migrate(db);
    transaction(db, () => {
      insertRows(db, "settings", kept);
      insertRows(db, "task_fences", fences);
    });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    db.close();
    removeTmp();
    throw error;
  }
  db.close();

  let previousDb: string | null = null;
  if (exists) {
    previousDb = beforeRestorePath(dbPath, new Date());
    for (const suffix of SQLITE_SIDE_FILES) {
      if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, previousDb + suffix);
    }
  }
  renameSync(tmpPath, dbPath);
  removeTmp();
  const attachments = options.attachments
    ? copyAttachmentFiles(
        dump.tasks.flatMap((b) => b.task_attachments),
        options.attachments.from,
        options.attachments.to,
      )
    : { copied: 0, missing: 0 };
  return { counts: dump.manifest.counts, schemaVersion: dump.manifest.schemaVersion, previousDb, attachments };
}

export interface LiveRestoreResult {
  counts: Record<string, number>;
  /** The board as it was before, beside the database file; null for an in-memory database. */
  safetyCopy: string | null;
}

/**
 * Replaces the board in the open database `db` with the dump, without swapping files under the open handle. The
 * dump is upgraded to the current schema, the board is copied to `<db>.before-restore-<time>` with VACUUM INTO,
 * and every table the dump holds is wiped and loaded in one transaction with the same checks as restoreBoard;
 * the machine's own settings (the backup setup, the T3 token, Sail's pause) stay. It runs synchronously, so
 * nothing else on the server (the scheduler, a request) writes in between. The caller publishes board.reset.
 *
 * `server` has what every board shares (ADR 0050), when that isn't `db`. The backup's replaces it only as `alone`, for a
 * server's only board: with others there, those would change with a restore of this one.
 */
export function restoreBoardLive(
  db: Db,
  dump: BoardDump,
  now: Date = new Date(),
  server: { db: Db; alone: boolean } | null = null,
): LiveRestoreResult {
  const current = upgradeDump(dump);
  const main = (db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(
    (d) => d.name === "main",
  );
  const safetyCopy = main?.file ? beforeRestorePath(main.file, now) : null;
  if (safetyCopy) db.prepare("VACUUM INTO ?").run(safetyCopy);
  if (safetyCopy && server?.alone) keepShared(safetyCopy, server.db);
  const kept = (db.prepare("SELECT key, value_json FROM settings ORDER BY key").all() as BackupRow[]).filter(
    (r) => !EXPORTED_SETTINGS.has(String(r.key)) && !RETIRED_EXPORTED_SETTINGS.has(String(r.key)),
  );
  // What machines had of the board being replaced, read before loadDump wipes the tables it fills, with the links of
  // each such task as they are now: the backup's copy may lack a session that still runs there, which is stopped too.
  // And what an earlier restore saved for a machine not told yet: this one replaces that record, not what it names.
  const had = db
    .prepare(
      `SELECT task_id, machine_id FROM task_holds UNION SELECT task_id, machine_id FROM lost_holds
       UNION SELECT task_id, machine_id FROM gone_holds`,
    )
    .all() as Array<{ task_id: string; machine_id: string }>;
  const before = createHoldsRepo(createSql(db));
  const linksNow = new Map(
    [...new Set(had.map((h) => h.task_id))].map((taskId) => [
      taskId,
      (db.prepare("SELECT * FROM task_links WHERE task_id = ?").all(taskId) as unknown as LinkRow[]).map(toLink),
    ]),
  );
  const linksBefore = new Map(
    had.map(({ task_id: taskId, machine_id: machineId }) => [
      `${taskId}:${machineId}`,
      mergeStopLinks(linksNow.get(taskId) ?? [], before.loss(taskId, machineId)?.links ?? []),
    ]),
  );
  // Off outside the transaction (SQLite ignores it inside one): see loadDump.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    // One transaction, the board and what its machines are to be told alike: never the one without the other.
    const replace = () => transaction(db, () => replaceLive(db, current, kept, had, linksBefore, now));
    if (server?.alone) {
      transaction(server.db, () => {
        replaceSharedRows(server.db, sharedRowsIn(current), SHARED_EXPORTED);
        replace();
      });
    } else replace();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  return { counts: current.manifest.counts, safetyCopy };
}

/**
 * Puts what every board shares into the copy of a board kept from before a restore that replaces both, so the copy has all
 * that was replaced.
 */
export function keepShared(copyPath: string, server: Db): void {
  const copy = openDatabase(copyPath);
  try {
    replaceSharedRows(copy, sharedRowsOf(server), SHARED_EXPORTED);
  } finally {
    copy.close();
  }
}

function replaceLive(
  db: Db,
  current: BoardDump,
  kept: BackupRow[],
  had: ReadonlyArray<{ task_id: string; machine_id: string }>,
  linksBefore: ReadonlyMap<string, TaskLink[]>,
  now: Date,
): void {
  loadDump(db, current, kept);
  // The restored tasks are the board's own, so no machine holds one any more. A machine that held or was still to
  // give up one the backup has is told to stop and push it, as for a task taken back (the next hand-back pass reads
  // lost_holds). One the backup lacks is gone, as if deleted: there is nothing on the board for its work to go to.
  db.exec("DELETE FROM task_holds; DELETE FROM lost_holds; DELETE FROM gone_holds; DELETE FROM machine_picks");
  // The map of folders isn't in a backup (the machines report it again), but it must fit the restored projects: with
  // foreign keys off nothing cascaded, and a restored folder project's key is its machine's row whatever was there.
  db.exec(`DELETE FROM project_folders WHERE project_id NOT IN (SELECT id FROM projects);
      INSERT INTO project_folders (project_id, machine_id, path, remote, state, seen_at)
      SELECT p.id, p.machine_id, p.machine_folder, p.machine_folder_remote, 'ready', NULL
      FROM projects p JOIN fleet f ON f.id = p.machine_id
      WHERE p.machine_folder IS NOT NULL
      ON CONFLICT (project_id, machine_id) DO UPDATE SET path = excluded.path, remote = excluded.remote,
        state = CASE WHEN path = excluded.path THEN state ELSE 'ready' END,
        seen_at = CASE WHEN path = excluded.path THEN seen_at ELSE NULL END`);
  // Session usage comes back as the backup has it, so how far each machine's activity was read means nothing now:
  // the next read starts from the beginning (usage replaces, commits dedupe by hash). Commits aren't in a backup, as
  // the machines' reflogs say them again; a project's go with it.
  db.exec(`DELETE FROM activity_watermarks;
      DELETE FROM machine_commits WHERE project_id NOT IN (SELECT id FROM projects)`);
  // Each under a fence count of its own (task_fences, which no restore touches): what was sent there before is refused.
  const holds = createHoldsRepo(createSql(db));
  const exists = db.prepare(
    "SELECT EXISTS (SELECT 1 FROM tasks WHERE id = ?) AS task, EXISTS (SELECT 1 FROM fleet WHERE id = ?) AS machine",
  );
  const at = now.toISOString();
  for (const { task_id: taskId, machine_id: machineId } of had) {
    const found = exists.get(taskId, machineId) as { task: number; machine: number };
    if (!found.machine) continue;
    const links = linksBefore.get(`${taskId}:${machineId}`) ?? [];
    if (found.task) holds.setLost({ taskId, machineId, lostAt: at }, links);
    else holds.setGone(taskId, machineId, links);
  }
}

/** What a dump has that no board on Cortex does: a project known by its folder, and a repository several projects are of. */
function notOfCortex(dump: BoardDump) {
  const repositories = dump.projects.flatMap((p) => (p.repository ? [String(p.repository)] : []));
  return {
    shared: repositories.find((address, i) => repositories.indexOf(address) !== i),
    withFolder: dump.projects.find((p) => p.workspace_root),
  };
}

/** Whether a board on Cortex could have written the dump, so it can be put in place of one. */
export function fitsCortex(dump: BoardDump): boolean {
  const { withFolder, shared } = notOfCortex(dump);
  return !withFolder && !shared;
}

/**
 * Refuses a dump a cloud server can't hold (docs/features/cortex.md#projects-by-repository): projects with folders, which
 * it would then not find by repository, or two projects of one repository. Its own dumps have neither.
 */
export function assertCloudDump(dump: BoardDump): void {
  const { withFolder, shared } = notOfCortex(dump);
  if (!withFolder && !shared) return;
  const why = withFolder
    ? `its project ${String(withFolder.title)} has a folder there`
    : `several of its projects are of ${shared}`;
  throw new AppError(
    "VALIDATION",
    `This is the backup of a board on a computer (${why}). A board in the cloud restores only its own backups.`,
  );
}
