import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BOARD_DB_FILE, SERVER_DB_FILE } from "./onDisk.ts";

// Whether a folder is an old board server's, from before Cortex (docs/features/board-moves.md): the folder a runner
// must never open as its own store, as that would upgrade the old board in place, which is only ever read.

/** The number of the last migrations of the versions before Cortex: a database at it or before was one of theirs. */
const LAST_BEFORE_CORTEX = "069";

/** The tables of `dir`'s first board's database and the last migration it ran, or null with none that opens. */
function firstBoardOf(
  dir: string,
): { tables: Set<string>; count: (table: string) => number; last: string | null } | null {
  const path = join(dir, BOARD_DB_FILE);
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
      ["machine_tokens", "fleet_tokens", "tasks"]
        .filter((t) => tables.has(t))
        .map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n]),
    );
    return { tables, count: (t) => counts.get(t) ?? 0, last: name };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const beforeCortex = (last: string | null) => last !== null && last.slice(0, 3) <= LAST_BEFORE_CORTEX;

/**
 * Whether `dir` holds an old board server's data. A list of boards is only ever a board server's. A database of a
 * version before Cortex is a board's when it has tasks and no board holds a token for it: a runner of those versions
 * kept the tokens boards paired with, and no tasks of its own. One of this version, or none, isn't.
 */
export function holdsOldBoard(dir: string): boolean {
  if (existsSync(join(dir, SERVER_DB_FILE))) return true;
  const board = firstBoardOf(dir);
  if (!board || !beforeCortex(board.last)) return false;
  return board.count("machine_tokens") + board.count("fleet_tokens") === 0 && board.count("tasks") > 0;
}

/** Whether `dir`'s first board is of a version before Cortex: a board server's, which only a bring reads. */
export function holdsBoardBeforeCortex(dir: string): boolean {
  return beforeCortex(firstBoardOf(dir)?.last ?? null);
}
