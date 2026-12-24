import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  attachmentExtension,
  BoardDump,
  isAttachmentPathId,
  LEGACY_SAIL_BACKUP_FILE,
  renamedDump,
  TASK_BUNDLE_TABLES,
  type BackupRow,
  type TaskBundle,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";

// The folder form of a dump, laid out for git: one file per task, sharded by the month it was created so old
// folders stop changing, and events by the month they happened (they only grow at the end). Every file is
// deterministic: the same board gives byte-identical files, so an unchanged board makes no commit.

const ROOT_FILES = {
  manifest: "manifest.json",
  settings: "settings.json",
  projects: "projects.json",
  label_colors: "labels.json",
  task_relations: "relations.json",
  counters: "counters.json",
  task_templates: "templates.json",
  sail_settings: "sail.json",
  sail_recurring: "recurring.json",
  sail_custom: "custom-automations.json",
  skills: "skills.json",
  suggestions: "suggestions.json",
  task_transfers: "transfers.json",
  applied_transfers: "applied-transfers.json",
  project_moves: "project-moves.json",
  moved_tasks: "moved-tasks.json",
  session_usage: "usage.json",
  session_usage_cursor: "usage-cursors.json",
  session_usage_thread: "usage-threads.json",
} as const;
/** What the backup run says about the machine beside its dump (MachineInfo); not part of the board's dump. */
export const MACHINE_INFO_FILE = "machine.json";
const TASKS_DIR = "tasks";
const EVENTS_DIR = "events";
/** Pasted images, as `attachments/<task id>/<id>.<ext>`: the same layout as the data dir's `attachments/`. */
const ATTACHMENTS_DIR = "attachments";

/** The names a dump puts at the top of its folder, so moving a flat dump into a machine folder takes all of it. */
export const DUMP_ENTRIES: readonly string[] = [
  ...Object.values(ROOT_FILES),
  LEGACY_SAIL_BACKUP_FILE,
  TASKS_DIR,
  EVENTS_DIR,
  ATTACHMENTS_DIR,
];

/** "2026-10" from an ISO timestamp; rows with no usable date share one folder. */
const monthOf = (iso: unknown): string => {
  const match = typeof iso === "string" ? /^\d{4}-\d{2}/.exec(iso) : null;
  return match ? match[0] : "undated";
};

/** One row per line, so a change to a row is a one-line diff. */
const rowsJson = (rows: readonly BackupRow[], indent = ""): string =>
  rows.length === 0 ? "[]" : `[\n${rows.map((r) => `${indent}  ${JSON.stringify(r)}`).join(",\n")}\n${indent}]`;

const taskJson = (bundle: TaskBundle): string =>
  [
    "{",
    `  "task": ${JSON.stringify(bundle.task)},`,
    TASK_BUNDLE_TABLES.map((table) => `  "${table}": ${rowsJson(bundle[table], "  ")}`).join(",\n"),
    "}",
  ].join("\n");

export const taskFilePath = (task: BackupRow): string =>
  // A machine-numbered task (#E7) has its prefix in the name, so it never shares a file with the board's #7.
  `${TASKS_DIR}/${monthOf(task.created_at)}/task-${String(task.number_prefix ?? "")}${String(task.number)}.json`;

/**
 * Where an attachment's file is under an attachments folder, with "/" separators; null for a row whose ids aren't
 * ids (a backup is untrusted input, and these become path segments).
 */
export const attachmentRelPath = (row: BackupRow): string | null =>
  [row.task_id, row.id].every(isAttachmentPathId)
    ? `${String(row.task_id)}/${String(row.id)}.${attachmentExtension(String(row.mime)) ?? "bin"}`
    : null;

/** The dump as folder files: relative path (with "/") to contents. */
export function dumpFiles(dump: BoardDump): Map<string, string> {
  const files = new Map<string, string>();
  const add = (path: string, body: string) => files.set(path, `${body}\n`);
  add(ROOT_FILES.manifest, JSON.stringify(dump.manifest, null, 2));
  add(ROOT_FILES.settings, rowsJson(dump.settings));
  add(ROOT_FILES.projects, rowsJson(dump.projects));
  add(ROOT_FILES.label_colors, rowsJson(dump.label_colors));
  add(ROOT_FILES.task_relations, rowsJson(dump.task_relations));
  add(ROOT_FILES.counters, rowsJson(dump.counters));
  add(ROOT_FILES.sail_settings, rowsJson(dump.sail_settings));
  add(ROOT_FILES.sail_recurring, rowsJson(dump.sail_recurring));
  add(ROOT_FILES.sail_custom, rowsJson(dump.sail_custom));
  add(ROOT_FILES.skills, rowsJson(dump.skills));
  add(ROOT_FILES.suggestions, rowsJson(dump.suggestions));
  add(ROOT_FILES.task_transfers, rowsJson(dump.task_transfers));
  add(ROOT_FILES.applied_transfers, rowsJson(dump.applied_transfers));
  add(ROOT_FILES.project_moves, rowsJson(dump.project_moves));
  add(ROOT_FILES.moved_tasks, rowsJson(dump.moved_tasks));
  add(ROOT_FILES.session_usage, rowsJson(dump.session_usage));
  add(ROOT_FILES.session_usage_cursor, rowsJson(dump.session_usage_cursor));
  add(ROOT_FILES.session_usage_thread, rowsJson(dump.session_usage_thread));
  for (const bundle of dump.tasks) add(taskFilePath(bundle.task), taskJson(bundle));
  const months = new Map<string, BackupRow[]>();
  for (const event of dump.logbook_entries) {
    const month = monthOf(event.at);
    months.set(month, [...(months.get(month) ?? []), event]);
  }
  for (const [month, events] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    add(`${EVENTS_DIR}/${month}.json`, rowsJson(events));
  }
  return files;
}

/** Writes `contents` to `path` through a temp file, so a crash never leaves a half-written file. */
function writeAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, contents);
  renameSync(tmp, path);
}

/** Every file ending in `suffix` under `dir`, as paths relative to `root` with "/" separators. */
function filesUnder(root: string, dir: string, suffix = ".json"): string[] {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(suffix) && statSync(join(full, name)).isFile())
    .map((name) => relative(root, join(full, name)).split(sep).join("/"));
}

function removeEmptyDirs(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const child = join(dir, name);
    if (statSync(child).isDirectory()) removeEmptyDirs(child);
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

export interface WriteResult {
  written: string[];
  removed: string[];
}

/**
 * Writes the dump into `dir`, touching only files whose contents changed, and removes task and event files the
 * dump no longer has (a deleted task's file goes, so git history shows when), likewise images of tasks that are gone
 * from its `attachments/<id>/<id>.<ext>`. Anything else in `dir` (.git, a README) is left alone.
 */
export function writeDumpDir(
  dir: string,
  dump: BoardDump,
  /** The data dir's attachments folder, whose images are copied next to the JSON. */
  attachmentsDir?: string,
): WriteResult {
  const files = dumpFiles(dump);
  // Temp files a crash left behind would otherwise be committed with the next backup.
  const leftovers = [
    ...(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json.tmp")) : []),
    ...filesUnder(dir, TASKS_DIR, ".json.tmp"),
    ...filesUnder(dir, EVENTS_DIR, ".json.tmp"),
  ];
  for (const path of leftovers) rmSync(join(dir, path));
  const written: string[] = [];
  for (const [path, contents] of files) {
    const full = join(dir, path);
    if (existsSync(full) && readFileSync(full, "utf8") === contents) continue;
    writeAtomic(full, contents);
    written.push(path);
  }
  const removed = [...filesUnder(dir, TASKS_DIR), ...filesUnder(dir, EVENTS_DIR)].filter((path) => !files.has(path));
  // Where Sail's switches were until `sail.json`.
  if (existsSync(join(dir, LEGACY_SAIL_BACKUP_FILE))) removed.push(LEGACY_SAIL_BACKUP_FILE);
  // A board has no templates any more, and the file would bring its old ones back into a restore.
  if (existsSync(join(dir, ROOT_FILES.task_templates))) removed.push(ROOT_FILES.task_templates);
  for (const path of removed) rmSync(join(dir, path));
  removeEmptyDirs(join(dir, TASKS_DIR));
  if (attachmentsDir) {
    const wanted = new Set(
      dump.tasks.flatMap((b) => b.task_attachments).flatMap((row) => attachmentRelPath(row) ?? []),
    );
    // An image never changes once stored (its id is its name), so one already copied is left alone.
    for (const rel of wanted) {
      const to = join(dir, ATTACHMENTS_DIR, rel);
      const from = join(attachmentsDir, rel);
      if (existsSync(to) || !existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      written.push(`${ATTACHMENTS_DIR}/${rel}`);
    }
    // Only files in our own layout: the folder is a git repo that may hold other things of its own.
    const ours = /^attachments\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]+$/;
    const stale = filesUnder(dir, ATTACHMENTS_DIR, "").filter(
      (path) => ours.test(path) && !wanted.has(path.slice(ATTACHMENTS_DIR.length + 1)),
    );
    for (const path of stale) rmSync(join(dir, path));
    removed.push(...stale);
    removeEmptyDirs(join(dir, ATTACHMENTS_DIR));
  }
  return { written, removed };
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AppError("VALIDATION", `Cannot read ${path}: ${(error as Error).message}`);
  }
};

/** Whether `dir` holds a folder dump (has a manifest). */
export const isDumpDir = (dir: string): boolean => existsSync(join(dir, ROOT_FILES.manifest));

/** Just a folder's transfers.json rows (another machine's moves), without reading its whole dump; [] when absent. */
export function readTransferRows(dir: string): BackupRow[] {
  const path = join(dir, ROOT_FILES.task_transfers);
  if (!existsSync(path)) return [];
  const rows = readJson(path);
  return Array.isArray(rows) ? (rows as BackupRow[]) : [];
}

/** Reads a folder dump back into one BoardDump. */
export function readDumpDir(dir: string): BoardDump {
  if (!isDumpDir(dir)) throw new AppError("VALIDATION", `${dir} is not a backup: it has no ${ROOT_FILES.manifest}`);
  const root = (file: string) => readJson(join(dir, file));
  const tasks = filesUnder(dir, TASKS_DIR).map((path) => readJson(join(dir, path)) as TaskBundle);
  const events = filesUnder(dir, EVENTS_DIR).flatMap((path) => readJson(join(dir, path)) as BackupRow[]);
  const sailFile = [ROOT_FILES.sail_settings, LEGACY_SAIL_BACKUP_FILE].find((file) => existsSync(join(dir, file)));
  return parseDump({
    manifest: root(ROOT_FILES.manifest),
    settings: root(ROOT_FILES.settings),
    projects: root(ROOT_FILES.projects),
    label_colors: root(ROOT_FILES.label_colors),
    // Absent in backups taken before relations existed.
    task_relations: existsSync(join(dir, ROOT_FILES.task_relations)) ? root(ROOT_FILES.task_relations) : [],
    counters: root(ROOT_FILES.counters),
    // Only folders from when boards had templates have this file.
    task_templates: existsSync(join(dir, ROOT_FILES.task_templates)) ? root(ROOT_FILES.task_templates) : [],
    // Optional: folders written before Sail don't have it.
    ...(sailFile ? { sail_settings: root(sailFile) } : {}),
    ...(existsSync(join(dir, ROOT_FILES.sail_recurring)) ? { sail_recurring: root(ROOT_FILES.sail_recurring) } : {}),
    ...(existsSync(join(dir, ROOT_FILES.sail_custom)) ? { sail_custom: root(ROOT_FILES.sail_custom) } : {}),
    ...(existsSync(join(dir, ROOT_FILES.skills)) ? { skills: root(ROOT_FILES.skills) } : {}),
    ...(existsSync(join(dir, ROOT_FILES.suggestions)) ? { suggestions: root(ROOT_FILES.suggestions) } : {}),
    // Absent before moving tasks between machines.
    ...(existsSync(join(dir, ROOT_FILES.task_transfers)) ? { task_transfers: root(ROOT_FILES.task_transfers) } : {}),
    ...(existsSync(join(dir, ROOT_FILES.applied_transfers))
      ? { applied_transfers: root(ROOT_FILES.applied_transfers) }
      : {}),
    // Absent before token tracking, and before project moves.
    ...Object.fromEntries(
      (["session_usage", "session_usage_cursor", "session_usage_thread", "project_moves", "moved_tasks"] as const)
        .filter((table) => existsSync(join(dir, ROOT_FILES[table])))
        .map((table) => [table, root(ROOT_FILES[table])]),
    ),
    tasks: tasks.sort((a, b) => Number(a.task?.number) - Number(b.task?.number)),
    logbook_entries: events.sort((a, b) => Number(a.id) - Number(b.id)),
  });
}

/** The single-file form: the whole BoardDump as one JSON document, for moving a board by hand. */
export const dumpFileJson = (dump: BoardDump): string => `${JSON.stringify(dump, null, 2)}\n`;

/**
 * Copies the images of `rows` from a backup folder's `attachments/` into `toDir` (the data dir's). Returns how many
 * were copied and how many the backup has no file for (a single-file dump carries none).
 */
export function copyAttachmentFiles(
  rows: readonly BackupRow[],
  fromDumpDir: string | null,
  toDir: string,
): { copied: number; missing: number } {
  let copied = 0;
  let missing = 0;
  for (const row of rows) {
    const rel = attachmentRelPath(row);
    const from = fromDumpDir && rel ? join(fromDumpDir, ATTACHMENTS_DIR, rel) : null;
    if (!from || !existsSync(from)) {
      missing += 1;
      continue;
    }
    const to = join(toDir, rel!);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    copied += 1;
  }
  return { copied, missing };
}

/** Reads a backup from a folder or a single file. */
export function readDump(path: string): BoardDump {
  if (!existsSync(path)) throw new AppError("NOT_FOUND", `${path} does not exist`);
  return statSync(path).isDirectory() ? readDumpDir(path) : parseDump(readJson(path));
}

export function parseDump(value: unknown): BoardDump {
  const result = BoardDump.safeParse(renamedDump(value));
  if (!result.success) {
    throw new AppError("VALIDATION", `Not a valid backup: ${result.error.issues[0]?.message ?? "unknown error"}`, {
      issues: result.error.issues.slice(0, 5),
    });
  }
  return result.data;
}
