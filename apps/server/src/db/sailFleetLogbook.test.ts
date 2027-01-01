import { describe, expect, it, onTestFinished } from "vitest";
import { SCHEMA_BEFORE_SAIL, seedBoardBeforeSail } from "../test/boardBeforeSail.ts";
import { migrate, openDatabase, type Db } from "./database.ts";

// Migration 069 (069_sail_fleet_logbook.sql and its code half) on a board from before it.
/** Its code half, which runs last. Later migrations are left out: they add tables of their own. */
const THIS_MIGRATION = "069_sail_fleet_logbook_values";

const RENAMED_TABLES: Record<string, string> = {
  autopilot_auto_pauses: "sail_auto_pauses",
  autopilot_custom: "sail_custom",
  autopilot_digests: "sail_digests",
  autopilot_drafts: "sail_drafts",
  autopilot_recurring: "sail_recurring",
  autopilot_runs: "sail_runs",
  autopilot_settings: "sail_settings",
  machines: "fleet",
  machine_tokens: "fleet_tokens",
  machine_pairing_codes: "fleet_pairing_codes",
  machine_sync: "fleet_sync",
  task_events: "logbook_entries",
};

type Row = Record<string, unknown>;
const all = (db: Db, sql: string): Row[] => (db.prepare(sql).all() as Row[]).map((row) => ({ ...row }));
const tables = (db: Db): string[] =>
  all(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations'",
  ).map((row) => String(row.name));

describe("a board of v0.16.0", () => {
  it("has every row, key and setting of before under the names of Sail, Fleet and the Logbook (069)", () => {
    const db = openDatabase(":memory:", { migrateTo: SCHEMA_BEFORE_SAIL });
    onTestFinished(() => db.close());
    seedBoardBeforeSail(db);
    const count = (table: string) => all(db, `SELECT count(*) AS n FROM ${table}`)[0]!.n;
    const counted = new Map(tables(db).map((table) => [RENAMED_TABLES[table] ?? table, count(table)]));
    for (const table of Object.values(RENAMED_TABLES)) {
      expect({ table, rows: counted.get(table) }).not.toEqual({ table, rows: 0 });
    }
    const kinds = (type: string) => all(db, `SELECT name FROM sqlite_master WHERE type = '${type}'`).length;
    const was = [kinds("index"), kinds("trigger")];

    migrate(db, THIS_MIGRATION);
    expect(tables(db).toSorted()).toEqual([...counted.keys()].toSorted());
    expect(Object.fromEntries(tables(db).map((table) => [table, count(table)]))).toEqual(Object.fromEntries(counted));
    expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect([kinds("index"), kinds("trigger")]).toEqual(was);

    // A column's comment may still say Autopilot; nothing that is run does.
    const code = all(db, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL").map((row) =>
      `${String(row.name)} ${String(row.sql)}`.replace(/--.*$/gm, ""),
    );
    expect(code.filter((sql) => /autopilot|task_events|machine_(tokens|sync|pairing)|\bmachines\b/i.test(sql))).toEqual(
      [],
    );
    const pointsAtFleet = tables(db).filter((table) =>
      all(db, `PRAGMA foreign_key_list(${table})`).some((key) => key.table === "fleet"),
    );
    expect(pointsAtFleet.toSorted()).toEqual(["fleet_sync", "held_edits", "task_holds"]);

    expect(all(db, "SELECT id, sail FROM tasks ORDER BY number")).toEqual([
      { id: "epic", sail: null },
      { id: "flagged", sail: 1 },
      { id: "off", sail: 0 },
      { id: "plain", sail: null },
    ]);
    expect(all(db, "SELECT flag_sail FROM sail_recurring")).toEqual([{ flag_sail: 1 }]);
    expect(all(db, "SELECT name, sail_limits_json FROM fleet")).toEqual([
      { name: "engine", sail_limits_json: '{"maxRuns":2}' },
    ]);
    expect(all(db, "SELECT mode, config_json FROM sail_settings WHERE automation = 'fix_prs'")).toEqual([
      { mode: "on", config_json: '{"rounds":2,"onSailReview":false}' },
    ]);
    const settings = Object.fromEntries(
      all(db, "SELECT key, value_json FROM settings").map((row) => [row.key, JSON.parse(String(row.value_json))]),
    );
    expect(settings).toMatchObject({
      sailPaused: true,
      sailEngine: { maxRuns: 3, intervalSeconds: 90 },
      sailDismissedHints: ["start-here"],
    });
    expect(settings.notifications).toEqual({
      kinds: { sail_failed: false, sail_notice: true, checks_failed: true },
      popups: true,
    });
    // The filter is renamed; a label the user called "autopilot" is theirs.
    expect(settings.savedViews).toEqual([{ id: "v1", name: "Flagged", filters: { sail: "on", labels: "autopilot" } }]);
    expect(Object.keys(settings).filter((key) => /autopilot/i.test(key))).toEqual([]);
    expect(JSON.parse(String(all(db, "SELECT action_json FROM sail_custom")[0]!.action_json))).toMatchObject({
      prompt: "Look back:\nboard_logbook, then retry_sail_run where it failed.",
    });
    expect(all(db, "SELECT bundle_json FROM sail_drafts")).toEqual([
      { bundle_json: '{"automations":[{"action":{"kind":"agent","prompt":"Read board_logbook first."}}]}' },
    ]);
    expect(settings.customHandoffs).toEqual([{ id: "h1", prompt: "Look at mcp__aboard__board_logbook for {{task}}." }]);

    // What the history says happened is renamed, and nothing people wrote.
    expect(all(db, "SELECT actor, type, payload_json FROM logbook_entries ORDER BY id")).toEqual([
      { actor: "claude-code", type: "created", payload_json: '{"status":"planned"}' },
      { actor: "claude-code", type: "updated", payload_json: '{"fields":["title","sail"]}' },
      { actor: "claude-code", type: "note", payload_json: '{"text":"autopilot stays a word in a note"}' },
      {
        actor: "sail",
        type: "sail_run",
        payload_json: '{"automation":"fix_prs","title":"Fix PRs","status":"failed","summary":"fix PR #7"}',
      },
    ]);
    expect(all(db, "SELECT kind, dedupe_key FROM notifications ORDER BY id")).toEqual([
      { kind: "sail_failed", dedupe_key: "sail:run1" },
      { kind: "sail_notice", dedupe_key: "sail-paused:fix_prs:p1:1" },
      { kind: "checks_failed", dedupe_key: "checks:l1:abc" },
    ]);
    expect(all(db, "SELECT key, actor FROM attention_dismissals")).toEqual([{ key: "sail", actor: "user" }]);
    expect(
      all(
        db,
        `SELECT created_by AS who FROM tasks WHERE id = 'off'
         UNION ALL SELECT attention_actor FROM tasks WHERE id = 'plain'
         UNION ALL SELECT actor FROM task_relations
         UNION ALL SELECT opened_by FROM task_reviews
         UNION ALL SELECT reviewer FROM task_reviews
         UNION ALL SELECT resolved_by FROM review_findings
         UNION ALL SELECT actor FROM held_intents`,
      ).map((row) => row.who),
    ).toEqual(Array.from({ length: 7 }, () => "sail"));

    // So are the edits waiting for a machine; a machine's own log stays in its format.
    expect(all(db, "SELECT op, args_json FROM held_edits ORDER BY seq")).toEqual([
      { op: "tasks.update", args_json: '["plain",{"title":"New","sail":true},"user"]' },
      { op: "sail.retry", args_json: '["run1","sail"]' },
    ]);
    expect(all(db, "SELECT key FROM runner_state")).toEqual([{ key: "sail" }]);
    expect(all(db, "SELECT version, payload_json FROM change_log")).toEqual([
      { version: 2, payload_json: '{"state":{"task":{"autopilot":true}}}' },
    ]);

    // Taking the machine, the automation and the epic away takes what hangs off them, as before.
    db.exec("DELETE FROM fleet; DELETE FROM sail_custom; DELETE FROM tasks WHERE id = 'epic'");
    expect(all(db, "SELECT task_id FROM task_holds")).toEqual([]);
    expect(all(db, "SELECT machine_id FROM fleet_sync")).toEqual([]);
    expect(all(db, "SELECT automation FROM sail_settings")).toEqual([{ automation: "fix_prs" }]);
  });

  it("keeps its tasks, history and automations in today's version, where nothing it has counts as approved", () => {
    const db = openDatabase(":memory:", { migrateTo: SCHEMA_BEFORE_SAIL });
    onTestFinished(() => db.close());
    seedBoardBeforeSail(db);
    migrate(db, THIS_MIGRATION);
    const kept = [
      "SELECT id, number, title, status, kind, parent_id, sail, created_by, attention_message FROM tasks ORDER BY number",
      "SELECT id, title, workspace_root, position FROM projects",
      "SELECT task_id, at, actor, type, payload_json FROM logbook_entries ORDER BY id",
      "SELECT * FROM task_relations",
      "SELECT id, task_id, round, status, reviewer FROM task_reviews",
      "SELECT * FROM review_findings",
      "SELECT scope_kind, scope_id, automation, mode, config_json FROM sail_settings ORDER BY automation",
      "SELECT id, name, trigger_json, json_extract(action_json, '$.prompt') AS prompt FROM sail_custom",
      "SELECT id, automation, status, summary FROM sail_runs",
      "SELECT automation, project_id, reason FROM sail_auto_pauses",
      "SELECT id, project_id, name, enabled, flag_sail FROM sail_recurring",
      "SELECT id, instance_id, name, prefix FROM fleet",
      "SELECT task_id, machine_id, after_log_id FROM task_holds",
      "SELECT value FROM counters WHERE name = 'task_number'",
    ];
    const read = () => Object.fromEntries(kept.map((sql) => [sql, all(db, sql)]));
    const was = read();
    expect(Object.keys(was).filter((sql) => was[sql]!.length === 0)).toEqual([]);

    migrate(db);
    expect(read()).toEqual(was);
    expect(all(db, "SELECT value_json FROM settings WHERE key = 'sailPaused'")).toEqual([{ value_json: "true" }]);
    expect(
      all(
        db,
        "SELECT DISTINCT json_extract(approval_json, '$.how') AS how, json_extract(approval_json, '$.begun') AS begun FROM tasks",
      ),
    ).toEqual([{ how: "before_gate", begun: 0 }]);
    expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  });
});
