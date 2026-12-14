import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Where a server's databases are in its data dir (ADR 0033). On its own, as the cloud server's image needs it before there
// is a server: it brings each of them back from the bucket (docs/features/cortex.md#the-image).

/** The list of boards, and what else is the server's. */
export const SERVER_DB_FILE = "server.sqlite";
/** Every board's database, in a folder of its own for all but the first. */
export const BOARD_DB_FILE = "data.sqlite";
/** The folder in the data dir with every board but the first. The image has Litestream watch it. */
export const BOARDS_FOLDER = "boards";

export interface BoardPlace {
  id: string;
  /** The board the server had before it could hold several, whose files are in the data dir itself. */
  first: boolean;
}

export const boardDatabase = (dataDir: string, { id, first }: BoardPlace): string =>
  first ? join(dataDir, BOARD_DB_FILE) : join(dataDir, BOARDS_FOLDER, id, BOARD_DB_FILE);

/** The boards a server's database lists, archived ones included, or null when there is no such file. */
export function boardsOnDisk(dataDir: string): Array<BoardPlace & { name: string; archived: boolean }> | null {
  const path = join(dataDir, SERVER_DB_FILE);
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path);
  try {
    const rows = db
      .prepare("SELECT id, name, is_first, archived_at FROM boards ORDER BY is_first DESC, created_at, rowid")
      .all();
    return (rows as Array<{ id: string; name: string; is_first: number; archived_at: string | null }>).map((row) => ({
      id: row.id,
      name: row.name,
      first: row.is_first === 1,
      archived: row.archived_at !== null,
    }));
  } finally {
    db.close();
  }
}
