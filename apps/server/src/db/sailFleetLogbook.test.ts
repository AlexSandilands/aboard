import { afterEach, describe, expect, it } from "vitest";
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

describe("069: Sail, Fleet and the Logbook", () => {
  let db: Db;
  afterEach(() => db.close());

  const before = (): void => {
    db = openDatabase(":memory:", { migrateTo: SCHEMA_BEFORE_SAIL });
    seedBoardBeforeSail(db);
  };

  it("keeps every row, under the table's new name", () => {
    before();
    const count = (table: string) => all(db, `SELECT count(*) AS n FROM ${table}`)[0]!.n;
    const was = new Map(tables(db).map((table) => [RENAMED_TABLES[table] ?? table, count(table)]));
    for (const table of Object.values(RENAMED_TABLES)) expect(was.get(table), `${table} is seeded`).toBeGreaterThan(0);

    migrate(db, THIS_MIGRATION);
    expect(tables(db).toSorted()).toEqual([...was.keys()].toSorted());
    expect(Object.fromEntries(tables(db).map((table) => [table, count(table)]))).toEqual(Object.fromEntries(was));
    expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  });

  it("keeps every index, trigger and foreign key, none of them under an old name", () => {
    before();
    const kinds = (type: string) => all(db, `SELECT name FROM sqlite_master WHERE type = '${type}'`).length;
    const was = [kinds("index"), kinds("trigger")];
    migrate(db, THIS_MIGRATION);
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

    // Taking the machine, the automation and the epic away takes what hangs off them, as before.
    db.exec("DELETE FROM fleet; DELETE FROM sail_custom; DELETE FROM tasks WHERE id = 'epic'");
    expect(all(db, "SELECT task_id FROM task_holds")).toEqual([]);
    expect(all(db, "SELECT machine_id FROM fleet_sync")).toEqual([]);
    expect(all(db, "SELECT automation FROM sail_settings")).toEqual([{ automation: "fix_prs" }]);
  });

  it("keeps each task's flag and the rest of what was configured", () => {
    before();
    migrate(db, THIS_MIGRATION);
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
  });

  it("renames what the history says happened, and nothing people wrote", () => {
    before();
    migrate(db, THIS_MIGRATION);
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
  });

  it("renames the edits waiting for a machine, and leaves a machine's own log in its format", () => {
    before();
    migrate(db, THIS_MIGRATION);
    expect(all(db, "SELECT op, args_json FROM held_edits ORDER BY seq")).toEqual([
      { op: "tasks.update", args_json: '["plain",{"title":"New","sail":true},"user"]' },
      { op: "sail.retry", args_json: '["run1","sail"]' },
    ]);
    expect(all(db, "SELECT key FROM runner_state")).toEqual([{ key: "sail" }]);
    expect(all(db, "SELECT version, payload_json FROM change_log")).toEqual([
      { version: 2, payload_json: '{"state":{"task":{"autopilot":true}}}' },
    ]);
  });
});
