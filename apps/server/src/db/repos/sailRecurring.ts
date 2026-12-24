import { RecurringSchedule, type RecurringRule } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface RuleRow {
  id: string;
  project_id: string;
  name: string;
  task_title: string;
  details: string;
  labels_json: string;
  schedule_json: string;
  flag_sail: number;
  enabled: number;
  last_due_at: string;
  last_task_id: string | null;
  created_at: string;
  updated_at: string;
}

const toRule = (r: RuleRow): RecurringRule => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  taskTitle: r.task_title,
  details: r.details,
  labels: JSON.parse(r.labels_json) as string[],
  // Written through the schema, so it parses; a hand-edited row that doesn't is a corrupt database, not a rule.
  schedule: RecurringSchedule.parse(JSON.parse(r.schedule_json)),
  flagSail: r.flag_sail === 1,
  enabled: r.enabled === 1,
  lastDueAt: r.last_due_at,
  lastTaskId: r.last_task_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toRow = (r: RecurringRule) => ({
  id: r.id,
  project_id: r.projectId,
  name: r.name,
  task_title: r.taskTitle,
  details: r.details,
  labels_json: JSON.stringify(r.labels),
  schedule_json: JSON.stringify(r.schedule),
  flag_sail: r.flagSail ? 1 : 0,
  enabled: r.enabled ? 1 : 0,
  last_due_at: r.lastDueAt,
  last_task_id: r.lastTaskId,
  created_at: r.createdAt,
  updated_at: r.updatedAt,
});

/** Typed access to sail_recurring: the recurring-task rules of the Recurring tasks automation. */
export function createSailRecurringRepo(sql: Sql) {
  return {
    get(id: string): RecurringRule | null {
      const row = sql.get<RuleRow>("SELECT * FROM sail_recurring WHERE id = ?", id);
      return row ? toRule(row) : null;
    },
    all(): RecurringRule[] {
      return sql.all<RuleRow>("SELECT * FROM sail_recurring").map(toRule);
    },
    /** Oldest first, so a project's rules keep the order they were made in. */
    forProject(projectId: string): RecurringRule[] {
      return sql
        .all<RuleRow>("SELECT * FROM sail_recurring WHERE project_id = ? ORDER BY created_at, rowid", projectId)
        .map(toRule);
    },
    /** The rule called `name` (any case) in a project. */
    byName(projectId: string, name: string): RecurringRule | null {
      const row = sql.get<RuleRow>(
        "SELECT * FROM sail_recurring WHERE project_id = ? AND name = ? COLLATE NOCASE",
        projectId,
        name,
      );
      return row ? toRule(row) : null;
    },
    insert(rule: RecurringRule): void {
      sql.insert("sail_recurring", toRow(rule));
    },
    update(rule: RecurringRule): void {
      sql.update("sail_recurring", toRow(rule));
    },
    delete(id: string): void {
      sql.run("DELETE FROM sail_recurring WHERE id = ?", id);
    },
  };
}
