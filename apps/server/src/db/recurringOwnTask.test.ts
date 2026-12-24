import { afterEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDatabase } from "./database.ts";

const AT = "2026-12-01T09:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

type Row = Record<string, string | number | null>;

/** A board as it was before the migration, with one project and a rule named after each of `templates`. */
function boardWith(templates: Row[]) {
  const db = openDatabase(":memory:", { migrateTo: "108_carried_start_grants.sql" });
  dbs.push(db);
  const insert = (table: string, row: Row) => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
      ...Object.values(row),
    );
  };
  const times = { created_at: AT, updated_at: AT };
  insert("projects", { id: "p1", title: "Shop", position: "a0", ...times });
  for (const template of templates) insert("task_templates", { ...template, ...times });
  const rule = (id: string, name: string, templateId: string | null, more: Row = {}) =>
    insert("sail_recurring", {
      id,
      project_id: "p1",
      name,
      template_id: templateId,
      last_due_at: AT,
      schedule_json: JSON.stringify({ kind: "weekly", days: [1], time: "09:00" }),
      ...times,
      ...more,
    });
  return { db, insert, rule, times };
}

const rules = (db: Db) =>
  db.prepare("SELECT id, name, task_title, details, labels_json, enabled FROM sail_recurring ORDER BY id").all();

describe("a recurring rule's own task", () => {
  it("copies the template's title, description, labels and plan, placeholders as written", () => {
    const { db, rule } = boardWith([
      {
        id: "audit",
        name: "Audit",
        title_pattern: "Audit {{project}} {{date}}",
        description: "Go through the advisories of {{project}}.\n",
        labels_json: '["security","deps"]',
        plan_context: "Start with the lockfile.",
        phases_json: JSON.stringify([
          {
            title: "Look",
            steps: [{ title: "Run pnpm audit", notes: "Production only.\nSkip dev." }, { title: "List" }],
          },
          { title: "Empty", steps: [] },
          { title: "Fix", steps: [{ title: "Bump what it names" }] },
        ]),
      },
    ]);
    rule("r1", "Monthly audit", "audit");
    migrate(db);
    expect(rules(db)).toEqual([
      {
        id: "r1",
        name: "Monthly audit",
        task_title: "Audit {{project}} {{date}}",
        details: [
          "Go through the advisories of {{project}}.",
          "Start with the lockfile.",
          "**Look**\n\n- Run pnpm audit\n  Production only.\n  Skip dev.\n- List",
          "**Fix**\n\n- Bump what it names",
        ].join("\n\n"),
        labels_json: '["security","deps"]',
        enabled: 1,
      },
    ]);
  });

  it("keeps a rule whose template was deleted, switched off and titled with its name", () => {
    const { db, rule } = boardWith([{ id: "bare", name: "Bare" }]);
    rule("r1", "Weekly bump", null);
    rule("r2", "Untitled", "bare");
    rule("r3", "Off already", "bare", { enabled: 0 });
    migrate(db);
    expect(rules(db)).toMatchObject([
      { task_title: "Weekly bump", details: "", labels_json: "[]", enabled: 0 },
      { task_title: "Untitled", details: "", enabled: 1 },
      { task_title: "Off already", enabled: 0 },
    ]);
  });

  it("keeps the tasks made from templates, and takes the templates away", () => {
    const { db, insert, times } = boardWith([{ id: "bug", name: "Mine" }]);
    insert("tasks", {
      id: "t1",
      number: 1,
      project_id: "p1",
      title: "Made",
      status: "backlog",
      position: "a0",
      created_by: "user",
      status_changed_at: AT,
      template_id: "bug",
      ...times,
    });
    migrate(db);
    expect(db.prepare("SELECT title FROM tasks").all()).toEqual([{ title: "Made" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'task_templates%'").all()).toEqual([]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
