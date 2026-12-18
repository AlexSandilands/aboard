import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SERVICE_SWITCHES_FILE } from "@repo/contracts";
import { CONNECTION_FILE } from "../integrations/fleet/connectionFile.ts";
import { BOARD_DB_FILE, BOARDS_FOLDER, SERVER_DB_FILE } from "./onDisk.ts";

// What a data dir holds (docs/features/board-moves.md): an old board server's, from before Cortex, is the folder a runner
// must never open as its own store, as that would upgrade the old board in place, which is only ever read; a runner's
// is one it keeps, with its connection and switches.

/** The number of the last migrations of the versions before Cortex: a database at it or before was one of theirs. */
const LAST_BEFORE_CORTEX = "069";

/** What a board's database is, or null with none that opens as one. */
function boardOf(path: string): { count: (table: string) => number; last: string | null } | null {
  if (!existsSync(path)) return null;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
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
    return { count: (t) => counts.get(t) ?? 0, last: name };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const beforeCortex = (last: string | null) => last !== null && last.slice(0, 3) <= LAST_BEFORE_CORTEX;

/**
 * What `dir` holds, by what is there, as a runner, the service and the backup CLI choose their folder by it:
 * - `cortex`: a list of boards (`server.sqlite`) with boards of this version.
 * - `old-board`: an old board server's, from before Cortex: a list of boards with boards of a version before it, or one
 *   such board alone that isn't a runner's. Only a bring reads it; opening it would upgrade it in place.
 * - `runner`: a runner's things (its connection, the service's switches), or a board database with no list of boards
 *   that is this version's (a runner's store), or of a version before Cortex with a board's token and no tasks (a runner
 *   of those kept the tokens boards paired with, and no tasks of its own), or with nothing in it at all.
 * - `empty`: nothing of these, or no folder.
 */
export function folderKind(dir: string): "cortex" | "old-board" | "runner" | "empty" {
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
  if (holdsRunnerThings(dir)) return "runner";
  const board = boardOf(join(dir, BOARD_DB_FILE));
  if (!board) return "empty";
  if (!beforeCortex(board.last)) return "runner";
  const tokens = board.count("machine_tokens") + board.count("fleet_tokens");
  if (tokens > 0 && board.count("tasks") === 0) return "runner";
  // A board with projects or tasks, even one with no task yet; one with nothing at all loses nothing as a runner's store.
  return board.count("tasks") + board.count("projects") > 0 ? "old-board" : "runner";
}

/** Whether `dir` holds what only a runner keeps: its connection, or the service's switches. */
export const holdsRunnerThings = (dir: string): boolean =>
  existsSync(join(dir, SERVICE_SWITCHES_FILE)) || existsSync(join(dir, CONNECTION_FILE));

/** Whether `dir` holds an old board server's data, which a runner never opens as its store. */
export const holdsOldBoard = (dir: string): boolean => folderKind(dir) === "old-board";
