import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  brandEnv,
  githubRepositoryOf,
  BRAND,
  rejoinCommand,
  repositoryAddressOf,
  taskLabel,
  type BackupRow,
  type BoardDump,
  type MigrationExtras,
  type MigrationProject,
  type MoveImage,
  type OldBoard,
  type OldFolderReport,
  type OldMachine,
  type OldWorktree,
} from "@repo/contracts";
import { THIS_COMPUTERS } from "../boards/copySettings.ts";
import { FAILED, hostedRunnerOf, hostedRunnerWork, runnerEvidence, runnersInside } from "../boards/legacyFolder.ts";
import { BOARD_DB_FILE, BOARDS_FOLDER, SERVER_DB_FILE } from "../boards/onDisk.ts";
import { oldBoardHomeOf } from "../config.ts";
import { openDatabase, unknownMigrations, type Db } from "../db/database.ts";
import { serverDatabaseIsNewer } from "../db/serverDatabase.ts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { readInstanceId } from "../instance.ts";
import { combinedProjects, projectsOfDump } from "./fit.ts";
import { boardImages } from "./build.ts";
import { dumpBoard, dumpMigrationExtras } from "../services/backup/dump.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { sailOnInDump } from "../services/sailOn.ts";

// The reader of an old board server's data folder (docs/features/board-moves.md#migrating-into-cortex). Its databases
// are copied into a folder of our own and migrated there, so an older schema upgrades on the copy and the old folder
// is never written to; its images are read where they are.

/** The old board server's data folder on this computer: `BOARD_HOME`, else `~/.<id>`. */
export const oldDataDirOf = (env: NodeJS.ProcessEnv = process.env): string => oldBoardHomeOf(env);

/** Whether `dir` holds an old board server's data at all. */
export const hasOldData = (dir: string): boolean =>
  existsSync(join(dir, SERVER_DB_FILE)) || existsSync(join(dir, BOARD_DB_FILE));

/** A board of the old folder, read and ready to build. */
export interface OldFolderBoard {
  preview: OldBoard;
  /** At this version's schema, each project's repository filled from its folder's `origin` where it had none. */
  dump: BoardDump;
  extras: MigrationExtras;
  images: MoveImage[];
  /** Where its images are, in the old folder. */
  attachmentsDir: string;
  /** Each project's folder but the General project's, for this computer's runner on Cortex. */
  folders: Array<{ projectId: string; folder: string }>;
}

export interface OldFolder {
  report: OldFolderReport;
  boards: OldFolderBoard[];
}

export interface ReadOldFolderOptions {
  runGit: RunGit;
  /** Where a machine reaches the Cortex the boards go to, for the commands they rejoin with; null when unknown. */
  cortexUrl: string | null;
  /** The installs of this computer's runners: they aren't machines to rejoin, they have the folders. */
  ownRunners: readonly string[];
  /** Whether a process is alive; for tests. */
  alive?: (pid: number) => boolean;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It is there, and someone else's.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The process the old folder's `server.json` names, while it is alive. */
function liveServer(dir: string, alive: (pid: number) => boolean): { pid: number; url: string } | null {
  try {
    const file = JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { pid?: unknown; url?: unknown };
    if (typeof file.pid !== "number" || file.pid === process.pid) return null;
    return alive(file.pid) ? { pid: file.pid, url: typeof file.url === "string" ? file.url : "" } : null;
  } catch {
    return null;
  }
}

/**
 * A database copied out of the old folder: the file and its write-ahead log as they are, with no server running. Not
 * `VACUUM INTO`, which opens the old file, and SQLite may then make its shared-memory file beside it: this way nothing
 * of the old folder is opened for writing.
 */
function copyDatabase(from: string, to: string): void {
  copyFileSync(from, to);
  if (existsSync(`${from}-wal`)) copyFileSync(`${from}-wal`, `${to}-wal`);
}

/**
 * The old folder's databases as they stand on disk, each file's size and time: `key` changes when any of them does, and
 * `latest` is when one last changed. Reads no database.
 */
export function oldDatabasesStamp(dir: string): { key: string; latest: number } {
  const boards = join(dir, BOARDS_FOLDER);
  const databases = [
    join(dir, SERVER_DB_FILE),
    join(dir, BOARD_DB_FILE),
    ...(existsSync(boards) ? readdirSync(boards).map((id) => join(boards, id, BOARD_DB_FILE)) : []),
  ];
  const parts: string[] = [];
  let latest = 0;
  for (const path of databases.flatMap((db) => [db, `${db}-wal`])) {
    try {
      const stat = statSync(path);
      parts.push(`${path}:${stat.size}:${stat.mtimeMs}`);
      latest = Math.max(latest, stat.mtimeMs);
    } catch {
      // Not there: nothing to stamp.
    }
  }
  return { key: parts.join("|"), latest };
}

const tables = (db: Db): Set<string> =>
  new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (t) => t.name,
    ),
  );

interface ListedOldBoard {
  id: string;
  name: string;
  color: number;
  archived: boolean;
  first: boolean;
  /** Where a move or migration took it, if one did. */
  movedTo: string | null;
}

/** The boards `server.sqlite` lists, or the one board of a version from before the list. */
function listBoards(serverCopy: string | null): ListedOldBoard[] {
  if (!serverCopy) return [{ id: "first", name: "Main", color: 210, archived: false, first: true, movedTo: null }];
  const db = new DatabaseSync(serverCopy);
  try {
    const rows = db.prepare("SELECT * FROM boards ORDER BY is_first DESC, created_at, rowid").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => {
      let movedTo: string | null = null;
      try {
        const moved =
          typeof row.moved_json === "string" ? (JSON.parse(row.moved_json) as { state?: string; to?: string }) : null;
        if (moved?.state === "moved") movedTo = moved.to ?? "another server";
      } catch {
        // Unreadable: as if it never moved.
      }
      return {
        id: String(row.id),
        name: String(row.name),
        color: Number(row.color),
        archived: row.archived_at !== null,
        first: row.is_first === 1,
        movedTo,
      };
    });
  } finally {
    db.close();
  }
}

/** The machines the old server had, by install: the server's list and each board's own, this computer's left out. */
function machinesOf(
  serverCopy: string | null,
  boardDbs: readonly Db[],
  own: ReadonlySet<string>,
): Array<{ name: string; instanceId: string }> {
  const found = new Map<string, string>();
  const read = (db: Db, table: string) => {
    if (!tables(db).has(table)) return;
    for (const row of db.prepare(`SELECT name, instance_id FROM ${table} ORDER BY created_at, rowid`).all() as Array<{
      name: string;
      instance_id: string;
    }>) {
      if (!own.has(row.instance_id) && !found.has(row.instance_id)) found.set(row.instance_id, row.name);
    }
  };
  if (serverCopy) {
    const db = new DatabaseSync(serverCopy);
    try {
      read(db, "machines");
    } finally {
      db.close();
    }
  }
  for (const db of boardDbs) read(db, "fleet");
  return [...found].map(([instanceId, name]) => ({ name, instanceId }));
}

/**
 * Tasks a machine held, each in a sentence: the task comes as the board last knew it, and what the machine changed
 * since stays on it.
 */
function heldTasks(db: Db): string[] {
  if (!tables(db).has("task_holds")) return [];
  const rows = db
    .prepare(
      `SELECT t.number, t.number_prefix, t.title, h.held_at, f.name, f.last_seen_at
         FROM task_holds h JOIN tasks t ON t.id = h.task_id LEFT JOIN fleet f ON f.id = h.machine_id
        ORDER BY h.held_at`,
    )
    .all() as Array<{
    number: number;
    number_prefix: string | null;
    title: string;
    held_at: string;
    name: string | null;
    last_seen_at: string | null;
  }>;
  return rows.map((row) => {
    const label = taskLabel({ number: row.number, numberPrefix: row.number_prefix ?? "" });
    const machine = row.name ?? "a machine that was removed";
    const since = row.last_seen_at && row.last_seen_at > row.held_at ? row.last_seen_at : row.held_at;
    return `${label} ${row.title}: held by ${machine}. It comes as the board last knew it: changes made on ${machine} since ${since.slice(0, 10)} aren't brought.`;
  });
}

/** What an owner's request on a held task was, as the line naming it says it, with where to for a move. */
const requested = (
  action: string,
  args: { projectId?: string; epicId?: string; withTasks?: boolean },
  projects: Map<string, string>,
  epics: Map<string, string>,
) => {
  switch (action) {
    case "archive":
      return "archive it";
    case "delete":
      return args.withTasks ? "delete it with its tasks" : "delete it";
    case "move_project": {
      const to = args.projectId ? projects.get(args.projectId) : undefined;
      const project = to ? `move it to the project ${to}` : "move it to another project";
      if (!args.epicId) return project;
      const epic = epics.get(args.epicId);
      return epic ? `${project}, into its epic ${epic}` : `${project}, into one of its epics`;
    }
    case "archive_project":
      return "archive its project";
    case "delete_project":
      return "delete its project";
    default:
      return action.replaceAll("_", " ");
  }
};

/**
 * What the owner asked of a task while a machine held it, which waited for the task to come back, each in a sentence
 * with what it needs to be done again (where a move went). Read before the copy is upgraded: this version keeps no such
 * requests (088_no_held_copies.sql), so the task comes as it was, and the owner does it again on Cortex. One request is
 * one line for each task it is done to, however many held tasks it waited for.
 */
function heldRequests(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!tables(db).has("held_intents")) return [];
    const projects = new Map(
      (db.prepare("SELECT id, title FROM projects").all() as Array<{ id: string; title: string }>).map((p) => [
        p.id,
        p.title,
      ]),
    );
    const epics = new Map(
      (
        db.prepare("SELECT id, number, number_prefix, title FROM tasks WHERE kind = 'epic'").all() as Array<{
          id: string;
          number: number;
          number_prefix: string | null;
          title: string;
        }>
      ).map((e) => [e.id, `${taskLabel({ number: e.number, numberPrefix: e.number_prefix ?? "" })} ${e.title}`]),
    );
    const rows = db
      .prepare(
        `SELECT t.number, t.number_prefix, t.title, i.action, i.args_json
           FROM held_intents i JOIN tasks t ON t.id = i.target_id
          GROUP BY i.group_id, i.target_id
          ORDER BY min(i.seq)`,
      )
      .all() as Array<{
      number: number;
      number_prefix: string | null;
      title: string;
      action: string;
      args_json: string;
    }>;
    return rows.map((row) => {
      const label = taskLabel({ number: row.number, numberPrefix: row.number_prefix ?? "" });
      let args: { projectId?: string; epicId?: string; withTasks?: boolean } = {};
      try {
        args = JSON.parse(row.args_json) as typeof args;
      } catch {
        // A request whose details can't be read is still named.
      }
      const asked = requested(row.action, args, projects, epics);
      return `${label} ${row.title}: you asked to ${asked} while a machine held it, which waited for it to come back. It comes as it was: ${asked} again here.`;
    });
  } finally {
    db.close();
  }
}

const settingOf = (db: Db, key: string): unknown => {
  const row = db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as
    | { value_json: string }
    | undefined;
  try {
    return row ? JSON.parse(row.value_json) : null;
  } catch {
    return null;
  }
};

const generalOf = (db: Db): string | null => {
  const id = settingOf(db, GENERAL_PROJECT_KEY);
  return typeof id === "string" ? id : null;
};

/** The GitHub repository the board was backed up to, as `owner/name`: each board had a backup of its own. */
function backupOf(db: Db): string | null {
  const remote = settingOf(db, "backupRemote");
  if (settingOf(db, "backupEnabled") !== true || typeof remote !== "string") return null;
  const found = githubRepositoryOf(remote);
  return found ? `${found.owner}/${found.repo}` : null;
}

const count = (rows: readonly unknown[] | undefined) => rows?.length ?? 0;

/** What each project becomes on Cortex, as the build will make it. */
export function projectFates(dump: BoardDump, general: string | null): MigrationProject[] {
  const like = projectsOfDump(dump);
  const into = combinedProjects(like);
  return like.map((p) => {
    const row = dump.projects.find((q) => String(q.id) === p.id);
    const folder = row?.workspace_root ? String(row.workspace_root) : null;
    const target = into.get(p.id);
    return {
      id: p.id,
      title: p.title,
      archived: p.archived,
      fate: target ? "combined" : p.repository ? "repository" : folder && p.id !== general ? "folder" : "as-is",
      repository: p.repository,
      folder,
      into: target ? { id: target.id, title: target.title } : null,
      tasks: p.tasks,
    };
  });
}

/**
 * Where the old folder keeps git work: Sail's worktrees (its own, its runner's, each other board's), then the clones its
 * runner made of projects with no folder (`repos`), which those worktrees are checkouts of.
 */
export function oldGitDirs(dir: string): string[] {
  const boards = join(dir, BOARDS_FOLDER);
  let ids: string[] = [];
  try {
    ids = readdirSync(boards);
  } catch {
    // No other boards.
  }
  const places = [dir, join(dir, "runner"), ...ids.map((id) => join(boards, id))];
  return [...places.map((place) => join(place, "worktrees")), ...places.map((place) => join(place, "repos"))];
}

/**
 * One spelling of a folder: git names a worktree's repository by its long path, and the clone's own `.git` resolves
 * against the path it was found by, which on Windows may be a short `RUNNER~1` one.
 */
function sameFolder(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Git work in the old folder that nothing else has, which stays where it is: changes not committed, and commits on
 * branches no remote has. A worktree shares its clone's branches, so those are counted once a repository, on the first
 * of its folders found. Reads only: `git status` doesn't refresh an index in the old folder.
 */
export async function workOnlyHere(dirs: readonly string[], runGit: RunGit): Promise<OldWorktree[]> {
  const found: OldWorktree[] = [];
  const repositories = new Set<string>();
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git")) {
      const status = await runGit(["--no-optional-locks", "status", "--porcelain"], dir).catch(() => null);
      const changes = status?.code === 0 ? status.stdout.split("\n").filter((l) => l.trim()).length : 0;
      let unpushed = 0;
      const common = await runGit(["rev-parse", "--git-common-dir"], dir).catch(() => null);
      const repository = common?.code === 0 ? sameFolder(resolve(dir, common.stdout.trim())) : null;
      if (repository && !repositories.has(repository)) {
        repositories.add(repository);
        const ahead = await runGit(["rev-list", "--count", "--branches", "--not", "--remotes"], dir).catch(() => null);
        unpushed = ahead?.code === 0 ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0;
      }
      if (changes > 0 || unpushed > 0) found.push({ path: dir, changes, unpushed });
      return;
    }
    if (depth === 0) return;
    for (const entry of entries) if (entry.isDirectory()) await visit(join(dir, entry.name), depth - 1);
  };
  for (const dir of dirs) await visit(dir, 3);
  return found;
}

/** The repository each project's folder's `origin` names, for projects with none stored. */
async function origins(dump: BoardDump, runGit: RunGit): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const project of dump.projects) {
    if (project.repository || !project.workspace_root) continue;
    const folder = String(project.workspace_root);
    if (!existsSync(folder)) continue;
    const answer = await runGit(["remote", "get-url", "origin"], folder).catch(() => null);
    const address = answer?.code === 0 ? repositoryAddressOf(answer.stdout) : null;
    if (address) found.set(String(project.id), address);
  }
  return found;
}

/** Why the old folder can't be read now, or null. Reads `server.json` and the schemas only. */
export function oldFolderRefusal(dir: string, alive: (pid: number) => boolean = isAlive): string | null {
  // Only an old board server's folder is read, brought and removed: a runner's (the service's, say, named by the same
  // `HOME`) or one that can't be told is left as it is (`folderKind`).
  const kind = runnerEvidence(dir);
  if (kind === "runner") {
    return `${dir} is a runner's folder, not the old board server's, so it is left as it is. If the old boards are in another folder, set ${brandEnv("BOARD_HOME")} to it.`;
  }
  if (kind === "unclear") {
    return `${dir} holds what may be a runner's as well as a board's, so it is left as it is. If the old boards are in another folder, set ${brandEnv("BOARD_HOME")} to it.`;
  }
  const live = liveServer(dir, alive);
  if (live) {
    return `The old board server is running on it (process ${live.pid}${live.url ? `, ${live.url}` : ""}). Stop it first: quit the app or the older service that runs it. If nothing runs it, its last run didn't end cleanly: remove ${join(dir, "server.json")} yourself.`;
  }
  return null;
}

/**
 * What the old board's own runner still has that removing the old folder would delete without a word otherwise: its
 * changes the boards they are for haven't had, and the tasks it holds (`hostedRunnerWork`). Null for none.
 */
export function hostedRunnerWarning(dir: string): string | null {
  const work = hostedRunnerWork(dir);
  // One that couldn't be read refuses removing the old folder instead (`oldRemovalRefusal`).
  if (!work || work === FAILED) return null;
  const what = [
    work.unsent > 0
      ? `${work.unsent === 1 ? "a change" : `${work.unsent} changes`} to tasks it held that the board they are for hasn't had`
      : null,
    work.held > 0 ? `${work.held === 1 ? "a task" : `${work.held} tasks`} it holds for a board` : null,
  ].filter(Boolean);
  return `${hostedRunnerOf(dir)}, the runner the old board hosted, has ${what.join(", and ")}: removing the old folder deletes them. Let that board take them back first, or copy the folder.`;
}

/**
 * Why the old folder can't be removed now, or null: as it can't be read (`oldFolderRefusal`), or a runner's folder is
 * inside it, which a bring leaves alone and removing it would delete (`runnersInside`).
 */
export function oldRemovalRefusal(dir: string, alive: (pid: number) => boolean = isAlive): string | null {
  const refused = oldFolderRefusal(dir, alive);
  if (refused) return refused;
  const { runners, unread } = runnersInside(dir);
  if (unread) {
    return `Not everything in ${dir} could be looked through (${unread}), so nothing says a runner's folder isn't in it: it isn't removed from here. Look through it, and remove it yourself.`;
  }
  if (runners.length === 0) return null;
  return `${runners.join(", ")} inside ${dir} ${runners.length === 1 ? "is a runner's folder" : "are runners' folders"}, which removing it would delete. Move ${runners.length === 1 ? "it" : "them"} out of ${dir} first, or remove the rest yourself.`;
}

const newer = (dir: string) =>
  `A newer version of ${BRAND.name} used the boards in ${dir} last. Update this one, then bring them again.`;

/**
 * Reads the old folder `dir`: every board on its list, the machines and the worktrees with work not committed. Its
 * databases are copied into a temporary folder, removed again before this returns. Refuses (in `report.refusal`, with no
 * boards) while its server runs or when a newer version wrote it.
 */
export async function readOldFolder(dir: string, options: ReadOldFolderOptions): Promise<OldFolder> {
  const empty = (refusal: string | null): OldFolder => ({
    report: {
      dataDir: dir,
      refusal,
      boards: [],
      movedAlready: [],
      unreadable: [],
      machines: [],
      worktrees: [],
      backups: [],
    },
    boards: [],
  });
  if (!hasOldData(dir)) return empty(`There is no board server's data in ${dir}.`);
  const refusal = oldFolderRefusal(dir, options.alive);
  if (refusal) return empty(refusal);

  const work = mkdtempSync(join(tmpdir(), `${BRAND.id}-old-boards-`));
  const opened: Db[] = [];
  try {
    const serverPath = join(dir, SERVER_DB_FILE);
    let serverCopy: string | null = null;
    if (existsSync(serverPath)) {
      serverCopy = join(work, SERVER_DB_FILE);
      copyDatabase(serverPath, serverCopy);
      if (serverDatabaseIsNewer(serverCopy)) return empty(newer(dir));
    }
    const listed = listBoards(serverCopy);
    const boards: OldFolderBoard[] = [];
    const movedAlready: string[] = [];
    const unreadable: string[] = [];
    for (const board of listed) {
      if (board.movedTo) {
        movedAlready.push(board.name);
        continue;
      }
      const folder = board.first ? dir : join(dir, BOARDS_FOLDER, board.id);
      const path = join(folder, BOARD_DB_FILE);
      if (!existsSync(path)) {
        unreadable.push(`${board.name}: its database isn't there`);
        continue;
      }
      const copy = join(work, `${board.id}.sqlite`);
      copyDatabase(path, copy);
      let db: Db;
      let requests: string[];
      try {
        // Inside: a board whose database can't be read is left out, and the rest still come.
        if (unknownMigrations(copy).length > 0) return empty(newer(dir));
        requests = heldRequests(copy);
        db = openDatabase(copy);
      } catch (error) {
        unreadable.push(`${board.name}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      opened.push(db);
      const read = dumpBoard(db);
      const found = await origins(read, options.runGit);
      const dump: BoardDump = {
        ...read,
        projects: read.projects.map((p) => ({ ...p, repository: p.repository ?? found.get(String(p.id)) ?? null })),
      };
      const extras = dumpMigrationExtras(db, THIS_COMPUTERS);
      const general = generalOf(db);
      const attachmentsDir = join(folder, "attachments");
      const images = boardImages(dump, attachmentsDir);
      const live = dump.tasks.filter((b) => b.task.deleted_at == null);
      boards.push({
        preview: {
          id: board.id,
          name: board.name,
          color: board.color,
          archived: board.archived,
          counts: {
            tasks: live.length,
            projects: dump.projects.length,
            images: images.images.length,
            machineNumbered: dump.tasks.filter((b) => typeof b.task.number_prefix === "string" && b.task.number_prefix)
              .length,
            sailRuns: count(extras.tables.sail_runs),
            notifications: count(extras.tables.notifications),
          },
          missingImages: images.missing,
          projects: projectFates(dump, general),
          held: [...heldTasks(db), ...requests],
          sail: sailOnInDump(dump),
        },
        dump,
        extras,
        images: images.images,
        attachmentsDir,
        folders: dump.projects.flatMap((p: BackupRow) =>
          p.workspace_root && String(p.id) !== general
            ? [{ projectId: String(p.id), folder: String(p.workspace_root) }]
            : [],
        ),
      });
    }
    const own = new Set(options.ownRunners);
    const hosted = readInstanceId(join(dir, "runner"));
    if (hosted) own.add(hosted);
    const machines: OldMachine[] = machinesOf(serverCopy, opened, own).map((m) => ({
      name: m.name,
      command: rejoinCommand(options.cortexUrl),
    }));
    return {
      report: {
        dataDir: dir,
        refusal: null,
        boards: boards.map((b) => b.preview),
        movedAlready,
        unreadable,
        machines,
        worktrees: await workOnlyHere(oldGitDirs(dir), options.runGit),
        backups: [...new Set(opened.flatMap((db) => backupOf(db) ?? []))],
      },
      boards,
    };
  } finally {
    for (const db of opened) db.close();
    rmSync(work, { recursive: true, force: true });
  }
}
