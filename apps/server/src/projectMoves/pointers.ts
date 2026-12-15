import type { MovedAway } from "@repo/contracts";
import type { Db } from "../db/database.ts";

// What a board keeps of a task that moved away with its project (`moved_tasks`). Apart from the move itself, so the
// board's own services can read it without the server's board host.

type PointerRow = Record<string, string | number | null>;

const pointerFrom = (row: PointerRow): MovedAway => ({
  taskId: String(row.task_id),
  number: Number(row.number),
  numberPrefix: String(row.number_prefix),
  title: String(row.title),
  board: { id: String(row.to_board_id), name: String(row.to_board_name) },
  toNumber: Number(row.to_number),
  toNumberPrefix: String(row.to_number_prefix),
  at: String(row.moved_at),
});

/** A board's pointer to where a task that moved away went, by its id or its number there. */
export function pointerOf(db: Db, ref: string): MovedAway | null {
  const text = ref.trim();
  const byId = db.prepare("SELECT * FROM moved_tasks WHERE task_id = ?").get(text) as PointerRow | undefined;
  let row = byId;
  if (!row) {
    const match = /^#?([A-Za-z][A-Za-z0-9]{0,2}?)?(\d+)$/.exec(text);
    if (match) {
      row = db
        .prepare("SELECT * FROM moved_tasks WHERE number_prefix = ? AND number = ?")
        .get((match[1] ?? "").toUpperCase(), Number(match[2])) as PointerRow | undefined;
    }
  }
  return row ? pointerFrom(row) : null;
}

/** Every task that moved away from this board, by its id. */
export function pointersById(db: Db): Map<string, MovedAway> {
  const rows = db.prepare("SELECT * FROM moved_tasks").all() as PointerRow[];
  return new Map(rows.map((row) => [String(row.task_id), pointerFrom(row)]));
}
