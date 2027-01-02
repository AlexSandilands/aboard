import type { LogbookEntry } from "@repo/contracts";
import { jsonList, type Sql } from "./sql.ts";

interface EventRow {
  id: number;
  task_id: string;
  at: string;
  actor: string;
  type: string;
  payload_json: string;
}

const toEvent = (r: EventRow): LogbookEntry => ({
  id: r.id,
  taskId: r.task_id,
  at: r.at,
  actor: r.actor,
  type: r.type,
  payload: JSON.parse(r.payload_json || "{}") as Record<string, unknown>,
});

/** A Logbook entry with the task it is about, for reports over a period. */
export interface PeriodEvent extends LogbookEntry {
  number: number;
  numberPrefix: string;
  title: string;
  projectId: string;
}

/** Typed access to the Logbook (`logbook_entries`). */
export function createLogbookRepo(sql: Sql) {
  /** Latest event of any of these types per task. */
  const latestOfType = (taskIds: readonly string[], types: readonly string[]): LogbookEntry[] =>
    sql
      .all<EventRow>(
        `SELECT * FROM logbook_entries WHERE id IN (
           SELECT MAX(id) FROM logbook_entries
           WHERE type IN (SELECT value FROM json_each(?)) AND task_id IN (SELECT value FROM json_each(?))
           GROUP BY task_id)`,
        jsonList(types),
        jsonList(taskIds),
      )
      .map(toEvent);

  return {
    append(
      taskId: string,
      at: string,
      actor: string,
      type: string,
      payload: Record<string, unknown> = {},
    ): LogbookEntry {
      const result = sql.run(
        "INSERT INTO logbook_entries (task_id, at, actor, type, payload_json) VALUES (?, ?, ?, ?, ?)",
        taskId,
        at,
        actor,
        type,
        JSON.stringify(payload),
      );
      return { id: Number(result.lastInsertRowid), taskId, at, actor, type, payload };
    },
    /** A task's entries after `afterId`, oldest first. */
    after(taskId: string, afterId: number): LogbookEntry[] {
      return sql
        .all<EventRow>("SELECT * FROM logbook_entries WHERE task_id = ? AND id > ? ORDER BY id", taskId, afterId)
        .map(toEvent);
    },
    /** Drops a task's Logbook: a runner replacing a copy it was left with by the one the board hands it. */
    deleteForTask(taskId: string): void {
      sql.run("DELETE FROM logbook_entries WHERE task_id = ?", taskId);
    },
    /** The id of the newest entry of any task; 0 when there is none. */
    lastId(): number {
      return sql.get<{ id: number | null }>("SELECT MAX(id) AS id FROM logbook_entries")?.id ?? 0;
    },
    /** How many links of a kind were ever added to a task, removed ones included. */
    linksAdded(taskId: string, kind: string): number {
      return (
        sql.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM logbook_entries WHERE task_id = ? AND type = 'link_added' AND json_extract(payload_json, '$.kind') = ?",
          taskId,
          kind,
        )?.n ?? 0
      );
    },
    /** When the latest event by none of `actors` happened, or null when there is none. */
    lastAtExcept(taskId: string, actors: string | readonly string[]): string | null {
      const list = typeof actors === "string" ? [actors] : actors;
      return (
        sql.get<{ at: string | null }>(
          `SELECT MAX(at) AS at FROM logbook_entries WHERE task_id = ? AND actor NOT IN (${list.map(() => "?").join(", ")})`,
          taskId,
          ...list,
        )?.at ?? null
      );
    },
    /** When a task was last moved out of Done, or null when it never was. */
    lastReopenedAt(taskId: string): string | null {
      return (
        sql.get<{ at: string }>(
          `SELECT at FROM logbook_entries WHERE task_id = ? AND type = 'status_changed'
           AND json_extract(payload_json, '$.from') = 'done' ORDER BY id DESC LIMIT 1`,
          taskId,
        )?.at ?? null
      );
    },
    /** The most recent `limit` events for a task, oldest first. */
    recent(taskId: string, limit: number): LogbookEntry[] {
      return sql
        .all<EventRow>("SELECT * FROM logbook_entries WHERE task_id = ? ORDER BY id DESC LIMIT ?", taskId, limit)
        .map(toEvent)
        .reverse();
    },
    /** Events of these types at or after `from` and before `to`, oldest first, with their task's number, title and project. */
    between(types: readonly string[], from: string, to: string): PeriodEvent[] {
      return sql
        .all<EventRow & { number: number; number_prefix: string; title: string; project_id: string }>(
          `SELECT e.*, t.number, t.number_prefix, t.title, t.project_id FROM logbook_entries e JOIN tasks t ON t.id = e.task_id
           WHERE t.deleted_at IS NULL AND e.at >= ? AND e.at < ? AND e.type IN (SELECT value FROM json_each(?)) ORDER BY e.id`,
          from,
          to,
          jsonList(types),
        )
        .map((r) => ({
          ...toEvent(r),
          number: r.number,
          numberPrefix: r.number_prefix,
          title: r.title,
          projectId: r.project_id,
        }));
    },
    /**
     * Steps marked blocked or skipped and requests for attention, for counting. Picked in the database: most of the
     * Logbook is steps moving on.
     */
    frictionBetween(
      from: string,
      to: string,
    ): { type: "attention" | "blocked" | "skipped"; at: string; projectId: string }[] {
      return sql
        .all<{ type: "attention" | "blocked" | "skipped"; at: string; project_id: string }>(
          `SELECT CASE e.type WHEN 'attention_requested' THEN 'attention' ELSE json_extract(e.payload_json, '$.to') END AS type,
                  e.at, t.project_id
           FROM logbook_entries e JOIN tasks t ON t.id = e.task_id
           WHERE t.deleted_at IS NULL AND e.at >= ? AND e.at < ? AND (e.type = 'attention_requested'
             OR (e.type = 'step_updated' AND json_extract(e.payload_json, '$.to') IN ('blocked', 'skipped')))
           ORDER BY e.id`,
          from,
          to,
        )
        .map((r) => ({ type: r.type, at: r.at, projectId: r.project_id }));
    },
    /** Events of these types on these tasks, oldest first. */
    ofTypes(taskIds: readonly string[], types: readonly string[]): LogbookEntry[] {
      return sql
        .all<EventRow>(
          `SELECT * FROM logbook_entries
           WHERE task_id IN (SELECT value FROM json_each(?)) AND type IN (SELECT value FROM json_each(?)) ORDER BY id`,
          jsonList(taskIds),
          jsonList(types),
        )
        .map(toEvent);
    },
    /** Latest "note" event per task. */
    lastNotes(taskIds: readonly string[]): LogbookEntry[] {
      return latestOfType(taskIds, ["note"]);
    },
    latestOfType,
  };
}
