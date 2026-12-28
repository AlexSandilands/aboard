import { parseTaskNumberRef, type MovedAway } from "@repo/contracts";
import type { Db } from "../db/database.ts";

// What a board keeps of a task that moved away (`moved_tasks`). Apart from the move itself, so the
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
  ...(row.alone === 1 ? { alone: true } : {}),
});

/** A board's pointer to where a task that moved away went, by its id or its number there. */
export function pointerOf(db: Db, ref: string): MovedAway | null {
  const text = ref.trim();
  const byId = db.prepare("SELECT * FROM moved_tasks WHERE task_id = ?").get(text) as PointerRow | undefined;
  let row = byId;
  // A machine's prefix may hold digits, so `#E27` is `E` 27 or `E2` 7: the first reading that moved is the one.
  for (const { prefix, number } of row ? [] : parseTaskNumberRef(text)) {
    row = db.prepare("SELECT * FROM moved_tasks WHERE number_prefix = ? AND number = ?").get(prefix, number) as
      | PointerRow
      | undefined;
    if (row) break;
  }
  // The number a machine had given it before that, which names nothing else here.
  for (const { prefix, number } of row ? [] : parseTaskNumberRef(text)) {
    if (!prefix) continue;
    row = db
      .prepare(
        `SELECT * FROM moved_tasks WHERE json_extract(alias_json, '$.numberPrefix') = ? AND json_extract(alias_json, '$.number') = ?`,
      )
      .get(prefix, number) as PointerRow | undefined;
    if (row) break;
  }
  return row ? pointerFrom(row) : null;
}

/** Every task that moved away from this board, by its id. */
export function pointersById(db: Db): Map<string, MovedAway> {
  const rows = db.prepare("SELECT * FROM moved_tasks").all() as PointerRow[];
  return new Map(rows.map((row) => [String(row.task_id), pointerFrom(row)]));
}
