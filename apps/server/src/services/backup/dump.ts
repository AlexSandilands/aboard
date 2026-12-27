import {
  BACKUP_FORMAT_VERSION,
  BRAND,
  MIGRATION_TABLES,
  TASK_BUNDLE_TABLES,
  type BackupRow,
  type BoardDump,
  type MigrationExtras,
  type TaskBundle,
} from "@repo/contracts";
import { openSnapshot, parseJson, readTransaction, schemaVersion, type Db } from "../../db/database.ts";
import { allAtOnce, inPieces, type Pieces } from "../../pieces.ts";
import { EXPORTED_SETTINGS } from "../settings.ts";
import { SHARED_EXPORTED } from "./shared.ts";

/**
 * Columns left out of a dump. A link's snapshot is a cache the GitHub and T3 pollers rewrite on every poll; dumping
 * it would make every scheduled backup a commit. The pollers refill it after a restore.
 */
const EXCLUDED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  task_links: ["snapshot_json", "synced_at", "pr_changes_json"],
  // Rewritten on every read of a session, even when nothing was added.
  session_usage: ["updated_at"],
  session_usage_cursor: ["updated_at"],
  // A machine's id means nothing on another board; the name and letter it ran under travel as history.
  tasks: ["ran_on_machine_id"],
};

/** Per-task rows, each in a stable order that also reads naturally (plan order, round order). */
const TASK_ROWS_SQL: Record<(typeof TASK_BUNDLE_TABLES)[number], string> = {
  plan_phases: "SELECT * FROM plan_phases ORDER BY task_id, position, id",
  plan_steps:
    "SELECT s.* FROM plan_steps s JOIN plan_phases p ON p.id = s.phase_id ORDER BY s.task_id, p.position, p.id, s.position, s.id",
  task_links: "SELECT * FROM task_links ORDER BY task_id, created_at, rowid",
  task_attachments: "SELECT * FROM task_attachments WHERE task_id IS NOT NULL ORDER BY task_id, created_at, rowid",
  task_labels: "SELECT * FROM task_labels ORDER BY task_id, label",
  task_reviews: "SELECT * FROM task_reviews ORDER BY task_id, round",
  review_findings:
    "SELECT f.* FROM review_findings f JOIN task_reviews r ON r.id = f.review_id ORDER BY f.task_id, r.round, f.position",
  attention_dismissals: "SELECT * FROM attention_dismissals ORDER BY task_id, key",
};

/**
 * A T3 thread's title is only in its snapshot until a poll here keeps it as the link's label (`links.setSnapshot`), and
 * an old board's data never had that: so a dump carries it as the label, marked as the title. One somebody gave stays.
 */
const withThreadTitle = (row: BackupRow): BackupRow => {
  if (row.kind !== "t3_thread" || row.label || typeof row.snapshot_json !== "string") return row;
  const title = parseJson<{ title?: unknown }>(row.snapshot_json)?.title;
  if (typeof title !== "string" || !title.trim()) return row;
  const ref = typeof row.ref_json === "string" ? parseJson<Record<string, unknown>>(row.ref_json) : null;
  return { ...row, label: title.trim(), ...(ref ? { ref_json: JSON.stringify({ ...ref, titled: true }) } : {}) };
};

/** Rows read between two chances to be interrupted. */
const ROWS_AT_ONCE = 200;

function* rowsOf(db: Db, table: string, sql: string): Pieces<BackupRow[]> {
  const excluded = EXCLUDED_COLUMNS[table] ?? [];
  const rows: BackupRow[] = [];
  for (const read of db.prepare(sql).iterate() as Iterable<BackupRow>) {
    const row = { ...(table === "task_links" ? withThreadTitle(read) : read) };
    for (const column of excluded) delete row[column];
    rows.push(row);
    if (rows.length % ROWS_AT_ONCE === 0) yield;
  }
  return rows;
}

/**
 * Reads the whole board in one transaction, so the dump is a consistent snapshot. `server` is its server's database, when
 * that has what every board shares (ADR 0050): a dump carries it as a board of one's own does, so it can be restored alone.
 */
export function dumpBoard(db: Db, server: Db = db): BoardDump {
  const read = () => readTransaction(db, () => allAtOnce(dumpRows(db, server)));
  return server === db ? read() : readTransaction(server, read);
}

/**
 * `dumpBoard` as the board is at the call, read while the server goes on answering, and writing: in connections of its
 * own, where later writes don't show. A database in memory has no others, so it is read at once.
 */
export async function dumpBoardInPieces(db: Db, server: Db = db): Promise<BoardDump> {
  const [path, serverPath] = [db.location(), server.location()];
  if (!path || !serverPath) return dumpBoard(db, server);
  const own = openSnapshot(path);
  try {
    if (server === db) return await inPieces(dumpRows(own, own));
    const shared = openSnapshot(serverPath);
    try {
      return await inPieces(dumpRows(own, shared));
    } finally {
      shared.close();
    }
  } finally {
    own.close();
  }
}

function* dumpRows(db: Db, server: Db): Pieces<BoardDump> {
  const settingsIn = (from: Db) => rowsOf(from, "settings", "SELECT * FROM settings");
  const settings = (
    server === db
      ? yield* settingsIn(db)
      : [
          ...(yield* settingsIn(db)).filter((r) => !SHARED_EXPORTED.has(String(r.key))),
          ...(yield* settingsIn(server)).filter((r) => SHARED_EXPORTED.has(String(r.key))),
        ]
  )
    .filter((r) => EXPORTED_SETTINGS.has(String(r.key)))
    .sort((a, b) => (String(a.key) < String(b.key) ? -1 : 1));
  const projects = yield* rowsOf(db, "projects", "SELECT * FROM projects ORDER BY id");
  const labelColors = yield* rowsOf(db, "label_colors", "SELECT * FROM label_colors ORDER BY label");
  const counters = yield* rowsOf(db, "counters", "SELECT * FROM counters ORDER BY name");
  const relations = yield* rowsOf(db, "task_relations", "SELECT * FROM task_relations ORDER BY blocker_id, blocked_id");
  const sailIn = (from: Db, where = "") =>
    rowsOf(from, "sail_settings", `SELECT * FROM sail_settings ${where} ORDER BY scope_kind, scope_id, automation`);
  // In the order one table has them: board rows sort before those of epics and projects.
  const sail =
    server === db
      ? yield* sailIn(db)
      : [...(yield* sailIn(server)), ...(yield* sailIn(db, "WHERE scope_kind <> 'board'"))];
  const recurring = yield* rowsOf(
    db,
    "sail_recurring",
    "SELECT * FROM sail_recurring ORDER BY project_id, created_at, id",
  );
  const custom = yield* rowsOf(server, "sail_custom", "SELECT * FROM sail_custom ORDER BY created_at, id");
  const skills = yield* rowsOf(server, "skills", "SELECT * FROM skills ORDER BY name");
  const suggestions = yield* rowsOf(db, "suggestions", "SELECT * FROM suggestions ORDER BY created_at, id");
  const transfers = yield* rowsOf(db, "task_transfers", "SELECT * FROM task_transfers ORDER BY at, transfer_id");
  const applied = yield* rowsOf(
    db,
    "applied_transfers",
    "SELECT * FROM applied_transfers ORDER BY applied_at, transfer_id",
  );
  const projectMoves = yield* rowsOf(db, "project_moves", "SELECT * FROM project_moves ORDER BY at, id");
  const movedTasks = yield* rowsOf(db, "moved_tasks", "SELECT * FROM moved_tasks ORDER BY number_prefix, number");
  const tasks = yield* rowsOf(db, "tasks", "SELECT * FROM tasks ORDER BY number");
  const events = yield* rowsOf(db, "logbook_entries", "SELECT * FROM logbook_entries ORDER BY id");
  const usage = yield* rowsOf(
    db,
    "session_usage",
    "SELECT * FROM session_usage ORDER BY harness, session_id, source_file, day, model",
  );
  const cursors = yield* rowsOf(
    db,
    "session_usage_cursor",
    "SELECT * FROM session_usage_cursor ORDER BY harness, session_id, source_file",
  );
  const threads = yield* rowsOf(
    db,
    "session_usage_thread",
    "SELECT * FROM session_usage_thread ORDER BY thread_id, harness, session_id",
  );

  const bundles = new Map<string, TaskBundle>(
    tasks.map((task) => [
      String(task.id),
      {
        task,
        plan_phases: [],
        plan_steps: [],
        task_links: [],
        task_attachments: [],
        task_labels: [],
        task_reviews: [],
        review_findings: [],
        attention_dismissals: [],
      },
    ]),
  );
  const counts: Record<string, number> = {
    settings: settings.length,
    projects: projects.length,
    label_colors: labelColors.length,
    counters: counters.length,
    task_relations: relations.length,
    sail_settings: sail.length,
    sail_recurring: recurring.length,
    sail_custom: custom.length,
    skills: skills.length,
    suggestions: suggestions.length,
    task_transfers: transfers.length,
    applied_transfers: applied.length,
    project_moves: projectMoves.length,
    moved_tasks: movedTasks.length,
    tasks: tasks.length,
    logbook_entries: events.length,
    session_usage: usage.length,
    session_usage_cursor: cursors.length,
    session_usage_thread: threads.length,
  };
  for (const table of TASK_BUNDLE_TABLES) {
    const rows = yield* rowsOf(db, table, TASK_ROWS_SQL[table]);
    counts[table] = rows.length;
    for (const row of rows) bundles.get(String(row.task_id))![table].push(row);
  }

  return {
    manifest: {
      format: BACKUP_FORMAT_VERSION,
      app: BRAND.id,
      appVersion: BRAND.version,
      schemaVersion: schemaVersion(db),
      counts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
    },
    settings,
    projects,
    label_colors: labelColors,
    counters,
    task_templates: [],
    task_relations: relations,
    sail_settings: sail,
    sail_recurring: recurring,
    sail_custom: custom,
    skills,
    suggestions,
    task_transfers: transfers,
    applied_transfers: applied,
    project_moves: projectMoves,
    moved_tasks: movedTasks,
    tasks: [...bundles.values()],
    logbook_entries: events,
    session_usage: usage,
    session_usage_cursor: cursors,
    session_usage_thread: threads,
  };
}

/**
 * What a migration carries beside the dump: the rows of `MIGRATION_TABLES` this schema has, and the settings
 * named by `settings`, read in one transaction.
 */
export function dumpMigrationExtras(db: Db, settings: readonly string[]): MigrationExtras {
  return readTransaction(db, () => {
    const existing = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (t) => t.name,
      ),
    );
    const tables: MigrationExtras["tables"] = {};
    for (const table of MIGRATION_TABLES) {
      if (existing.has(table)) tables[table] = allAtOnce(rowsOf(db, table, `SELECT * FROM ${table} ORDER BY rowid`));
    }
    const wanted = new Set(settings);
    const rows = allAtOnce(rowsOf(db, "settings", "SELECT * FROM settings ORDER BY key")).filter((r) =>
      wanted.has(String(r.key)),
    );
    return { tables, settings: rows };
  });
}
