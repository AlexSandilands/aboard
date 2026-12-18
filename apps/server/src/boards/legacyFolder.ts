import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVICE_SWITCHES_FILE } from "@repo/contracts";
import { CONNECTION_FILE } from "../integrations/fleet/connectionFile.ts";
import { BOARD_DB_FILE, BOARDS_FOLDER, SERVER_DB_FILE } from "./onDisk.ts";

// What a data dir holds (docs/features/board-moves.md): an old board server's, from before Cortex, is the folder a runner
// must never open as its own store, as that would upgrade the old board in place, which is only ever read; a runner's
// is one it keeps, and never one a bring offers to remove.

/** The number of the last migrations of the versions before Cortex: a database at it or before was one of theirs. */
const LAST_BEFORE_CORTEX = "069";

/**
 * The file a runner writes in its data dir as it opens its stores, whatever it is joined to or switched to: the folder
 * is a runner's, for good.
 */
export const RUNNER_ROLE_FILE = "runner-role.json";

/** Marks `dir` as a runner's (`RUNNER_ROLE_FILE`), once. */
export function markRunnerFolder(dir: string, now: Date = new Date()): void {
  const path = join(dir, RUNNER_ROLE_FILE);
  if (!existsSync(path)) writeFileSync(path, `${JSON.stringify({ role: "runner", since: now.toISOString() })}\n`);
}

interface BoardFacts {
  count: (table: string) => number;
  last: string | null;
  /** Tasks with no row in `working_copies`: a runner of the versions before Cortex kept one for each task it had. */
  untracked: number;
  /** Rows of `working_copies` and `copied_projects`, which only a runner of those versions wrote. */
  copies: number;
  /** Projects besides the General one every server made and those a runner mapped to a board's (`copied_projects`). */
  ownProjects: number;
  /** A runner's changes to tasks it held that the board hasn't had yet (`change_log`), and the tasks it holds. */
  unsent: number;
  held: number;
}

/** A database that is there but couldn't be read: nothing says what it holds. */
export const FAILED = "failed";

/**
 * What a board's database is: null with none there, or one that opens with no board's tables in it, and `FAILED` when
 * it is there but couldn't be copied or read. Read from a copy, with its write-ahead log: opening it where it is, even to
 * read, leaves files beside it, and an old folder isn't written to.
 */
function inspect(path: string): BoardFacts | null | typeof FAILED {
  if (!existsSync(path)) return null;
  const copy = mkdtempSync(join(tmpdir(), "folder-kind-"));
  try {
    const copied = join(copy, "data.sqlite");
    copyFileSync(path, copied);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copied}-wal`);
    return factsOf(copied);
  } catch {
    return FAILED;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** What a board's database is, or null with none that reads as one (`inspect`). */
function boardOf(path: string): BoardFacts | null {
  const facts = inspect(path);
  return facts === FAILED ? null : facts;
}

function factsOf(path: string): BoardFacts | null | typeof FAILED {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch {
    return FAILED;
  }
  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    if (!tables.has("migrations") || !tables.has("tasks")) return null;
    const { name } = db.prepare("SELECT max(name) AS name FROM migrations").get() as { name: string | null };
    const counts = new Map(
      ["machine_tokens", "fleet_tokens", "tasks", "projects"]
        .filter((t) => tables.has(t))
        .map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n]),
    );
    const untracked = tables.has("working_copies")
      ? (
          db.prepare("SELECT count(*) AS n FROM tasks WHERE id NOT IN (SELECT task_id FROM working_copies)").get() as {
            n: number;
          }
        ).n
      : (counts.get("tasks") ?? 0);
    let general: string | null = null;
    try {
      const row = db.prepare("SELECT value_json FROM settings WHERE key = 'generalProjectId'").get() as
        | { value_json: string }
        | undefined;
      general = row ? String(JSON.parse(row.value_json)) : null;
    } catch {
      // No setting: every project counts.
    }
    const rows = (table: string) =>
      tables.has(table) ? (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n : 0;
    const copied = tables.has("copied_projects") ? " AND id NOT IN (SELECT project_id FROM copied_projects)" : "";
    const ownProjects = tables.has("projects")
      ? (
          db.prepare(`SELECT count(*) AS n FROM projects WHERE id IS NOT ?${copied}`).get(general) as {
            n: number;
          }
        ).n
      : 0;
    const copies = rows("working_copies") + rows("copied_projects");
    const held = tables.has("working_copies")
      ? (db.prepare("SELECT count(*) AS n FROM working_copies WHERE role = 'held'").get() as { n: number }).n
      : 0;
    return {
      count: (t) => counts.get(t) ?? 0,
      last: name,
      untracked,
      copies,
      ownProjects,
      unsent: rows("change_log"),
      held,
    };
  } catch {
    return FAILED;
  } finally {
    db.close();
  }
}

const beforeCortex = (last: string | null) => last !== null && last.slice(0, 3) <= LAST_BEFORE_CORTEX;

/** Whether `dir` holds what only a runner keeps: the mark it writes, its connection, or the service's switches. */
export const holdsRunnerThings = (dir: string): boolean =>
  [RUNNER_ROLE_FILE, SERVICE_SWITCHES_FILE, CONNECTION_FILE].some((file) => existsSync(join(dir, file)));

/** The folders a runner and the old board server used by default, as `config.ts` names them (`defaultHomeDir`). */
const knownRunnerHome = () => join(homedir(), `.${BRAND.id}-runner`);
const knownBoardHome = () => join(homedir(), `.${BRAND.id}`);
const sameFolder = (a: string, b: string) => {
  const named = (path: string) =>
    process.platform === "win32" || process.platform === "darwin" ? resolve(path).toLowerCase() : resolve(path);
  return named(a) === named(b);
};

type Kind = "cortex" | "old-board" | "runner" | "unclear" | "empty";

/**
 * What `dir` holds (`folderKind`), and whether something in it says it is a runner's or can't be told (`evidence`),
 * not only what a lone database of this version would be.
 */
function judged(dir: string, chosen: boolean): { kind: Kind; evidence: boolean } {
  const things = holdsRunnerThings(dir);
  if (existsSync(join(dir, SERVER_DB_FILE))) {
    // A runner never makes a list of boards: its things beside one are of two servers, and which counts isn't known.
    if (things) return { kind: "unclear", evidence: true };
    const boards = [join(dir, BOARD_DB_FILE)];
    try {
      for (const id of readdirSync(join(dir, BOARDS_FOLDER))) boards.push(join(dir, BOARDS_FOLDER, id, BOARD_DB_FILE));
    } catch {
      // Only the first board.
    }
    const found = boards.map(boardOf).find((board) => board !== null);
    // A list with no board that opens says nothing of its version: kept from a runner as an old board would be.
    return { kind: !found || beforeCortex(found.last) ? "old-board" : "cortex", evidence: false };
  }
  const board = boardOf(join(dir, BOARD_DB_FILE));
  if (!board) return { kind: things ? "runner" : "empty", evidence: things };
  // This version's: a runner's store, as Cortex keeps a list of boards beside its own.
  if (!beforeCortex(board.last)) return { kind: "runner", evidence: things };
  const tokens = board.count("machine_tokens") + board.count("fleet_tokens");
  const ofRunner = things || board.copies > 0;
  const ofBoard = board.untracked > 0 || board.ownProjects > 0;
  // A runner's things and a board's tasks or projects: neither is sure, and opening it would upgrade both.
  if (ofRunner && ofBoard) return { kind: "unclear", evidence: true };
  if (ofRunner) return { kind: "runner", evidence: true };
  // A runner kept a working copy of each task it had: tasks without are a board's, whatever paired with it.
  if (board.untracked > 0) return { kind: "old-board", evidence: false };
  // A board's token with no task: a runner's, unless projects of its own say a board's too.
  if (tokens > 0)
    return board.ownProjects > 0 ? { kind: "unclear", evidence: true } : { kind: "runner", evidence: true };
  if (ofBoard) return { kind: "old-board", evidence: false };
  // The General project alone, which both made first: where it is says which, or the owner naming it a runner's.
  if (chosen || sameFolder(dir, knownRunnerHome())) return { kind: "runner", evidence: true };
  if (sameFolder(dir, knownBoardHome())) return { kind: "old-board", evidence: false };
  return { kind: "unclear", evidence: true };
}

/**
 * What `dir` holds, as a runner, the service, a bring and the backup CLI choose their folder by:
 * - `runner`: a runner's own things (`holdsRunnerThings`) and nothing of a board's, or a board database with no list of
 *   boards that is this version's (a runner's store), or of a version before Cortex that a runner of those kept:
 *   `working_copies` or `copied_projects` rows and no task or project of a board's, or a board's token and no task or
 *   project at all.
 * - `cortex`: a list of boards (`server.sqlite`) with boards of this version.
 * - `old-board`: an old board server's, from before Cortex: a list of boards with boards of a version before it, or one
 *   such board alone with tasks or projects of its own and nothing of a runner's. Only a bring reads it; opening it would
 *   upgrade it in place.
 * - `unclear`: something of a runner's beside a board's (a list of boards, or tasks or projects of a version before
 *   Cortex), or a database of a version before Cortex with nothing but the General project, which both made, in neither
 *   one's usual folder. Nothing opens it, a bring doesn't offer it, and the owner names the folder they mean. `chosen`
 *   (the owner named it as the runner's folder) settles the General-only one as a runner's.
 * - `empty`: nothing of these, or no folder.
 */
export function folderKind(dir: string, chosen = false): Kind {
  return judged(dir, chosen).kind;
}

/**
 * Whatever says `dir` is a runner's, or can't be told (`folderKind`): null for none of it, as for an old board, a
 * Cortex, or a database of this version alone. A bring takes no folder this says anything of.
 */
export function runnerEvidence(dir: string): "runner" | "unclear" | null {
  const { kind, evidence } = judged(dir, false);
  return evidence && (kind === "runner" || kind === "unclear") ? kind : null;
}

/** Where a board server of the versions before Cortex kept the runner it hosted, in its own data dir. */
export const hostedRunnerOf = (dir: string): string => join(dir, "runner");

/** The most folders `runnersInside` looks through before it gives up. */
const MOST_FOLDERS = 100_000;

/**
 * The boards the old folder's list (`SERVER_DB_FILE`) names, by id, read from a copy: none with no list, and `FAILED`
 * when it is there but couldn't be read.
 */
function listedBoards(dir: string): Set<string> | typeof FAILED {
  const path = join(dir, SERVER_DB_FILE);
  if (!existsSync(path)) return new Set();
  const copy = mkdtempSync(join(tmpdir(), "folder-kind-"));
  try {
    const copied = join(copy, SERVER_DB_FILE);
    copyFileSync(path, copied);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copied}-wal`);
    const db = new DatabaseSync(copied);
    try {
      return new Set(
        (db.prepare("SELECT id FROM boards").all() as Array<{ id: unknown }>).map((row) => String(row.id)),
      );
    } finally {
      db.close();
    }
  } catch {
    return FAILED;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * The runners' folders anywhere inside `dir`, which removing it would take with them, looked for in every folder it
 * holds (a link to a folder or a file isn't followed, as removing doesn't follow it either): one a runner marked
 * (`holdsRunnerThings`), or with a runner's store: a database of this version, or of a version before Cortex that a
 * runner kept (`working_copies` or `copied_projects` rows, or a board's token, but for a board the old folder's list
 * names, in `boards`). The old board's own runner (`hostedRunnerOf`), of its version, is part of the old folder: what
 * only it has is among what removing it warns of (`hostedRunnerWork`). `unread` names a folder that couldn't be looked
 * through or a database in it that couldn't be read, or says there were too many: then nothing says what removing it
 * would take.
 */
export function runnersInside(dir: string): { runners: string[]; unread: string | null } {
  const runners: string[] = [];
  const hosted = hostedRunnerOf(dir);
  const boards = join(dir, BOARDS_FOLDER);
  const listed = listedBoards(dir);
  if (listed === FAILED) return { runners, unread: join(dir, SERVER_DB_FILE) };
  const stack = [dir];
  let looked = 0;
  while (stack.length > 0) {
    const folder = stack.pop()!;
    if (++looked > MOST_FOLDERS) return { runners, unread: `more than ${MOST_FOLDERS} folders in ${dir}` };
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return { runners, unread: folder };
    }
    if (folder !== dir) {
      const listedBoard = dirname(folder) === boards && listed.has(basename(folder));
      const store = runnerStoreIn(folder, entries, { hosted: folder === hosted, listedBoard });
      if (store === FAILED) return { runners, unread: join(folder, BOARD_DB_FILE) };
      if (store) {
        runners.push(folder);
        continue;
      }
    }
    for (const entry of entries) if (entry.isDirectory()) stack.push(join(folder, entry.name));
  }
  return { runners, unread: null };
}

function runnerStoreIn(
  folder: string,
  entries: Array<{ name: string; isFile(): boolean }>,
  { hosted, listedBoard }: { hosted: boolean; listedBoard: boolean },
): boolean | typeof FAILED {
  const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  if ([RUNNER_ROLE_FILE, SERVICE_SWITCHES_FILE, CONNECTION_FILE].some((file) => files.has(file))) return true;
  // A link isn't a file here: removing the folder takes the link, not what it points to.
  if (!files.has(BOARD_DB_FILE)) return false;
  const store = inspect(join(folder, BOARD_DB_FILE));
  if (store === FAILED) return FAILED;
  if (!store) return false;
  // This version's: a runner's store, or a Cortex board the list names.
  if (!beforeCortex(store.last)) return !listedBoard;
  if (hosted) return false;
  // What only a runner wrote says a runner's, even in the folder of a board the list names.
  if (store.copies > 0) return true;
  if (listedBoard) return false;
  return store.count("machine_tokens") + store.count("fleet_tokens") > 0;
}

/**
 * What the old board's own runner (`hostedRunnerOf`), of a version before Cortex, still has that nothing else does: its
 * changes to tasks the board they are for hasn't had (`change_log`), and the tasks it holds. Read from a copy, with its
 * write-ahead log. Null when it has neither, or there is none, or what is there is a link (which removing the old folder
 * leaves, with what it points to); `FAILED` when its database is there but couldn't be read.
 */
export function hostedRunnerWork(dir: string): { unsent: number; held: number } | null | typeof FAILED {
  const folder = hostedRunnerOf(dir);
  const db = join(folder, BOARD_DB_FILE);
  try {
    if (!lstatSync(folder).isDirectory() || !lstatSync(db).isFile()) return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : FAILED;
  }
  const store = inspect(db);
  if (store === FAILED) return FAILED;
  if (!store || !beforeCortex(store.last) || (store.unsent === 0 && store.held === 0)) return null;
  return { unsent: store.unsent, held: store.held };
}

/**
 * Why a runner won't run in `dir`, or null: an old board server's folder, which it would upgrade in place, or one it
 * can't tell, which it leaves as it is. `name` is the setting for the runner's folder, and `given` whether it named
 * `dir` (else `dir` is the default).
 */
export function runnerRefusal(dir: string, name: string, given: boolean): string | null {
  const kind = folderKind(dir, given);
  const elsewhere = given
    ? `Unset ${name}, or set it to an empty folder, to run the runner elsewhere`
    : `Set ${name} to an empty folder to run the runner there`;
  if (kind === "old-board") {
    return `${dir} holds the board server's data from before Cortex, so a runner won't run there. ${elsewhere}, and bring those boards into Cortex.`;
  }
  if (kind === "unclear") {
    return `${dir} holds what may be a board's and a runner's from before Cortex, so a runner won't open it, nor a bring take it. ${elsewhere}, and keep this folder until you know which it was.`;
  }
  return null;
}
