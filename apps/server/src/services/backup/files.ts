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
import { allAtOnce, inPieces, type Pieces } from "../../pieces.ts";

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
/**
 * What a backup said about its machine beside the dump, while tasks could be moved between machines: the address of each
 * project's checkout (`remotes`), by project id, among others. Not written any more.
 */
export const MACHINE_INFO_FILE = "machine.json";
const TASKS_DIR = "tasks";
const EVENTS_DIR = "events";
/** Pasted images, as `attachments/<task id>/<id>.<ext>`: the same layout as the data dir's `attachments/`. */
export const ATTACHMENTS_DIR = "attachments";

/** The names a dump puts at the top of its folder, so moving a flat dump into a board's folder takes all of it. */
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

/** Rows turned into JSON between two chances to be interrupted. */
const ROWS_AT_ONCE = 200;

/** One row per line, so a change to a row is a one-line diff. */
function* rowsJson(rows: readonly BackupRow[], indent = ""): Pieces<string> {
  if (rows.length === 0) return "[]";
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(`${indent}  ${JSON.stringify(row)}`);
    if (lines.length % ROWS_AT_ONCE === 0) yield;
  }
  return `[\n${lines.join(",\n")}\n${indent}]`;
}

function* taskJson(bundle: TaskBundle): Pieces<string> {
  const tables: string[] = [];
  for (const table of TASK_BUNDLE_TABLES) tables.push(`  "${table}": ${yield* rowsJson(bundle[table], "  ")}`);
  return ["{", `  "task": ${JSON.stringify(bundle.task)},`, tables.join(",\n"), "}"].join("\n");
}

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

function* manifestJson(dump: BoardDump): Pieces<string> {
  yield;
  return JSON.stringify(dump.manifest, null, 2);
}

/** The dump's folder files: each one's path (with "/"), and how to make its contents, one file at a time. */
function filesOf(dump: BoardDump): Map<string, () => Pieces<string>> {
  const files = new Map<string, () => Pieces<string>>();
  files.set(ROOT_FILES.manifest, () => manifestJson(dump));
  const rows = (path: string, of: readonly BackupRow[]) => files.set(path, () => rowsJson(of));
  rows(ROOT_FILES.settings, dump.settings);
  rows(ROOT_FILES.projects, dump.projects);
  rows(ROOT_FILES.label_colors, dump.label_colors);
  rows(ROOT_FILES.task_relations, dump.task_relations);
  rows(ROOT_FILES.counters, dump.counters);
  rows(ROOT_FILES.sail_settings, dump.sail_settings);
  rows(ROOT_FILES.sail_recurring, dump.sail_recurring);
  rows(ROOT_FILES.sail_custom, dump.sail_custom);
  rows(ROOT_FILES.skills, dump.skills);
  rows(ROOT_FILES.suggestions, dump.suggestions);
  rows(ROOT_FILES.task_transfers, dump.task_transfers);
  rows(ROOT_FILES.applied_transfers, dump.applied_transfers);
  rows(ROOT_FILES.project_moves, dump.project_moves);
  rows(ROOT_FILES.moved_tasks, dump.moved_tasks);
  rows(ROOT_FILES.session_usage, dump.session_usage);
  rows(ROOT_FILES.session_usage_cursor, dump.session_usage_cursor);
  rows(ROOT_FILES.session_usage_thread, dump.session_usage_thread);
  for (const bundle of dump.tasks) files.set(taskFilePath(bundle.task), () => taskJson(bundle));
  const months = new Map<string, BackupRow[]>();
  for (const event of dump.logbook_entries) {
    const month = monthOf(event.at);
    const events = months.get(month);
    if (events) events.push(event);
    else months.set(month, [event]);
  }
  for (const [month, events] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    rows(`${EVENTS_DIR}/${month}.json`, events);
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
  /** Images the dump names that have no file to copy: one may still come. */
  missing: number;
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
  return allAtOnce(writing(dir, dump, attachmentsDir));
}

/** `writeDumpDir` while the server goes on answering. A dump is a copy, so what changes meanwhile isn't in it. */
export const writeDumpDirInPieces = (dir: string, dump: BoardDump, attachmentsDir?: string): Promise<WriteResult> =>
  inPieces(writing(dir, dump, attachmentsDir));

function* writing(dir: string, dump: BoardDump, attachmentsDir?: string): Pieces<WriteResult> {
  const files = filesOf(dump);
  // Temp files a crash left behind would otherwise be committed with the next backup.
  const leftovers = [
    ...(existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json.tmp")) : []),
    ...filesUnder(dir, TASKS_DIR, ".json.tmp"),
    ...filesUnder(dir, EVENTS_DIR, ".json.tmp"),
  ];
  for (const path of leftovers) rmSync(join(dir, path));
  const written: string[] = [];
  let missing = 0;
  for (const [path, make] of files) {
    yield;
    const contents = `${yield* make()}\n`;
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
      yield;
      const to = join(dir, ATTACHMENTS_DIR, rel);
      const from = join(attachmentsDir, rel);
      if (existsSync(to)) continue;
      if (!existsSync(from)) {
        missing += 1;
        continue;
      }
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
  return { written, removed, missing };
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
