import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SERVICE_SWITCHES_FILE } from "@repo/contracts";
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
  /** Projects besides the General one every server made. */
  ownProjects: number;
}

/**
 * What a board's database is, or null with none that opens as one. Read from a copy, with its write-ahead log: opening
 * it where it is, even to read, leaves files beside it, and an old folder isn't written to.
 */
function boardOf(path: string): BoardFacts | null {
  if (!existsSync(path)) return null;
  const copy = mkdtempSync(join(tmpdir(), "folder-kind-"));
  try {
    const copied = join(copy, "data.sqlite");
    copyFileSync(path, copied);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copied}-wal`);
    return factsOf(copied);
  } catch {
    return null;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

function factsOf(path: string): BoardFacts | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch {
    return null;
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
    const ownProjects = tables.has("projects")
      ? (
          db.prepare("SELECT count(*) AS n FROM projects WHERE id IS NOT ?").get(general) as {
            n: number;
          }
        ).n
      : 0;
    return { count: (t) => counts.get(t) ?? 0, last: name, untracked, ownProjects };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const beforeCortex = (last: string | null) => last !== null && last.slice(0, 3) <= LAST_BEFORE_CORTEX;

/** Whether `dir` holds what only a runner keeps: the mark it writes, its connection, or the service's switches. */
export const holdsRunnerThings = (dir: string): boolean =>
  [RUNNER_ROLE_FILE, SERVICE_SWITCHES_FILE, CONNECTION_FILE].some((file) => existsSync(join(dir, file)));

/**
 * What `dir` holds, as a runner, the service, a bring and the backup CLI choose their folder by:
 * - `runner`: a runner's own things (`holdsRunnerThings`), or a board database with no list of boards that is this
 *   version's (a runner's store), or of a version before Cortex that a runner of those kept: each of its tasks has its
 *   `working_copies` row, it held a board's token and no task, or it has nothing but the General project.
 * - `cortex`: a list of boards (`server.sqlite`) with boards of this version.
 * - `old-board`: an old board server's, from before Cortex: a list of boards with boards of a version before it, or one
 *   such board alone with projects or tasks of its own, none a runner's. Only a bring reads it; opening it would upgrade
 *   it in place.
 * - `unclear`: a database of a version before Cortex with some tasks a runner's and some not. Nothing opens it, a bring
 *   doesn't offer it, and the owner names the folder they mean.
 * - `empty`: nothing of these, or no folder.
 */
export function folderKind(dir: string): "cortex" | "old-board" | "runner" | "unclear" | "empty" {
  const evidence = runnerEvidence(dir);
  if (evidence) return evidence;
  if (existsSync(join(dir, SERVER_DB_FILE))) {
    const boards = [join(dir, BOARD_DB_FILE)];
    try {
      for (const id of readdirSync(join(dir, BOARDS_FOLDER))) boards.push(join(dir, BOARDS_FOLDER, id, BOARD_DB_FILE));
    } catch {
      // Only the first board.
    }
    const found = boards.map(boardOf).find((board) => board !== null);
    // A list with no board that opens says nothing of its version: kept from a runner as an old board would be.
    return !found || beforeCortex(found.last) ? "old-board" : "cortex";
  }
  const board = boardOf(join(dir, BOARD_DB_FILE));
  if (!board) return "empty";
  return beforeCortex(board.last) ? "old-board" : "runner";
}

/**
 * Whatever says `dir` is a runner's, whatever else it holds: its own things, or a database of a version before Cortex
 * that a runner of those kept (`folderKind`). `unclear` for one with some tasks of each; null for none of it. A bring
 * takes no folder this says anything of.
 */
export function runnerEvidence(dir: string): "runner" | "unclear" | null {
  if (holdsRunnerThings(dir)) return "runner";
  if (existsSync(join(dir, SERVER_DB_FILE))) return null;
  const board = boardOf(join(dir, BOARD_DB_FILE));
  if (!board || !beforeCortex(board.last)) return null;
  const tasks = board.count("tasks");
  const tokens = board.count("machine_tokens") + board.count("fleet_tokens");
  if (tasks === 0) return tokens > 0 || board.ownProjects === 0 ? "runner" : null;
  if (board.untracked === 0) return "runner";
  // A board server's tasks have no working copy; a runner's all have one. Some of each is neither for sure.
  return board.untracked === tasks ? null : "unclear";
}

/** Whether `dir` holds an old board server's data, which a runner never opens as its store. */
export const holdsOldBoard = (dir: string): boolean => folderKind(dir) === "old-board";

/**
 * Why a runner won't run in `dir`, or null: an old board server's folder, which it would upgrade in place, or one it
 * can't tell, which it leaves as it is. `name` is the setting for the runner's folder, and `given` whether it named
 * `dir` (else `dir` is the default).
 */
export function runnerRefusal(dir: string, name: string, given: boolean): string | null {
  const kind = folderKind(dir);
  const elsewhere = given
    ? `Unset ${name}, or set it to an empty folder, to run the runner elsewhere`
    : `Set ${name} to an empty folder to run the runner there`;
  if (kind === "old-board") {
    return `${dir} holds the board server's data from before Cortex, so a runner won't run there. ${elsewhere}, and bring those boards into Cortex.`;
  }
  if (kind === "unclear") {
    return `${dir} holds tasks of a board and of a runner from before Cortex, so a runner won't open it, nor a bring take it. ${elsewhere}, and keep this folder until you know which it was.`;
  }
  return null;
}
