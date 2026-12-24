import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDatabase } from "./database.ts";
import { openServerDatabase, SERVER_SCHEMA_VERSION } from "./serverDatabase.ts";

const AT = "2026-12-01T09:00:00.000Z";
const undo: Array<() => void> = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

type Row = Record<string, string | number | null>;
const into = (db: Db) => (table: string, row: Row) => {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
    ...Object.values(row),
  );
};

/** What the settings held before: everything that goes, beside something that stays. */
const settingsBefore = (dryRun: boolean): Record<string, unknown> => ({
  sailEngine: {
    maxConcurrent: 4,
    dailyRunCap: 20,
    dailySpendCapUsd: 10,
    quietHours: { enabled: true, start: "22:00", end: "07:00" },
    dryRun,
    worktreeRetentionDays: 30,
    agentDefaults: { runner: "headless", budgetUsd: 5, timeoutMinutes: 45 },
  },
  notifications: { muteInQuietHours: false, kinds: { stalled: false } },
  headlessReviewBudgetUsd: 2,
  issueImportBudgetUsd: 1,
  modelPriceOverrides: { "my-model": { input: 1 } },
  modelPriceFetch: false,
  labelsUnused: ["kept"],
});
const SETTINGS_AFTER = {
  sailEngine: { maxConcurrent: 4, agentDefaults: { runner: "headless", timeoutMinutes: 45 } },
  notifications: { kinds: { stalled: false } },
  labelsUnused: ["kept"],
};
const settingsOf = (db: Db): Record<string, unknown> =>
  Object.fromEntries(
    (db.prepare("SELECT key, value_json FROM settings").all() as Array<{ key: string; value_json: string }>).map(
      ({ key, value_json }) => [key, JSON.parse(value_json)],
    ),
  );

const switchRow = (automation: string, mode: string, scope = "", config = "{}"): Row => ({
  scope_kind: scope === "" ? "board" : scope.startsWith("e") ? "epic" : "project",
  scope_id: scope,
  automation,
  mode,
  config_json: config,
  updated_at: AT,
  last_on_mode: mode === "on" ? "on" : null,
  last_on_at: mode === "on" ? AT : null,
});
const switchesOf = (db: Db) =>
  Object.fromEntries(
    (
      db.prepare("SELECT automation, scope_id, mode, config_json, last_on_mode FROM sail_settings").all() as Array<{
        automation: string;
        scope_id: string;
        mode: string;
        config_json: string;
        last_on_mode: string | null;
      }>
    ).map((r) => [`${r.automation}@${r.scope_id}`, [r.mode, r.last_on_mode, r.config_json]]),
  );

const LIMITS = JSON.stringify({ maxConcurrent: 2, dailyRunCap: 9, quietHours: { enabled: true } });

describe("a board from before budgets, caps and quiet hours went", () => {
  function boardWith(dryRun: boolean): Db {
    const db = openDatabase(":memory:", { migrateTo: "111_variables_to_inputs" });
    undo.push(() => db.close());
    const insert = into(db);
    for (const [key, value] of Object.entries(settingsBefore(dryRun))) {
      insert("settings", { key, value_json: JSON.stringify(value) });
    }
    insert("projects", { id: "shop", title: "Shop", position: "a", created_at: AT, updated_at: AT });
    insert("sail_settings", switchRow("fix_prs", "on", "", '{"budgetUsd":3,"timeoutMinutes":30}'));
    insert("sail_settings", switchRow("review_prs", "on", "shop", '{"budgetUsd":2}'));
    insert("sail_settings", switchRow("orchestrate", "on", "e1"));
    insert("sail_settings", switchRow("custom:c1", "off", "shop"));
    insert("sail_settings", switchRow("start_planned", "inherit", "shop"));
    insert("sail_recurring", {
      id: "r1",
      project_id: "shop",
      name: "Weekly",
      task_title: "Weekly",
      schedule_json: '{"kind":"weekly","days":[1],"time":"09:00"}',
      last_due_at: AT,
      created_at: AT,
      updated_at: AT,
    });
    migrate(db);
    return db;
  }
  const rulesOn = (db: Db) => db.prepare("SELECT enabled FROM sail_recurring").all();

  it("clears the settings and every budget, and leaves the switches where they were", () => {
    const db = boardWith(false);
    expect(settingsOf(db)).toEqual({ providers: [], ...SETTINGS_AFTER });
    expect(switchesOf(db)).toEqual({
      "fix_prs@": ["on", "on", '{"timeoutMinutes":30}'],
      "review_prs@shop": ["on", "on", "{}"],
      "orchestrate@e1": ["on", "on", "{}"],
      "custom:c1@shop": ["off", null, "{}"],
      "start_planned@shop": ["inherit", null, "{}"],
    });
    expect(rulesOn(db)).toEqual([{ enabled: 1 }]);
  });

  it("puts what was on in Preview while Preview everything was on, in every scope, and switches the rules off", () => {
    const db = boardWith(true);
    expect(settingsOf(db)).toEqual({ providers: [], ...SETTINGS_AFTER });
    expect(switchesOf(db)).toEqual({
      "fix_prs@": ["preview", "preview", '{"timeoutMinutes":30}'],
      "review_prs@shop": ["preview", "preview", "{}"],
      "orchestrate@e1": ["preview", "preview", "{}"],
      "custom:c1@shop": ["off", null, "{}"],
      "start_planned@shop": ["inherit", null, "{}"],
    });
    expect(rulesOn(db)).toEqual([{ enabled: 0 }]);
  });

  it("leaves a machine only how many agents may run at once", () => {
    const db = openDatabase(":memory:", { migrateTo: "111_variables_to_inputs" });
    undo.push(() => db.close());
    const columns = db.prepare("PRAGMA table_info(fleet)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const machine = (id: string, limits: string | null): Row => ({
      ...Object.fromEntries(
        columns
          .filter((c) => c.notnull === 1 && c.dflt_value === null)
          .map((c) => [c.name, c.type === "INTEGER" ? 0 : `${c.name}-${id}`]),
      ),
      id,
      sail_limits_json: limits,
    });
    into(db)("fleet", machine("a", LIMITS));
    into(db)("fleet", machine("b", null));
    migrate(db);
    expect(db.prepare("SELECT id, sail_limits_json FROM fleet ORDER BY id").all()).toEqual([
      { id: "a", sail_limits_json: '{"maxConcurrent":2}' },
      { id: "b", sail_limits_json: null },
    ]);
  });
});

describe("a server whose boards share their settings already", () => {
  it.each([
    [false, "on"],
    [true, "preview"],
  ])("clears them there too (Preview everything %s)", (dryRun, mode) => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    undo.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "server.sqlite");
    const before = openServerDatabase(path);
    const insert = into(before);
    for (const [key, value] of Object.entries(settingsBefore(dryRun))) {
      insert("settings", { key, value_json: JSON.stringify(value) });
    }
    insert("sail_settings", switchRow("fix_prs", "on", "", '{"budgetUsd":3}'));
    insert("machines", {
      id: "m1",
      instance_id: "i1",
      name: "engine",
      prefix: "E",
      routes_json: "[]",
      known_as: "k",
      sail_limits_json: LIMITS,
      created_at: AT,
    });
    // One with a limit of the machine's agents, and one that had only quiet hours of its own.
    insert("machine_boards", { machine_id: "m1", board_id: "work", sail_limits_json: LIMITS });
    insert("machine_boards", { machine_id: "m1", board_id: "home", sail_limits_json: '{"quietHours":{}}' });
    before.exec(`PRAGMA user_version = ${SERVER_SCHEMA_VERSION - 1}`);
    before.close();

    const db = openServerDatabase(path);
    undo.push(() => db.close());
    expect(settingsOf(db)).toEqual(SETTINGS_AFTER);
    expect(switchesOf(db)).toEqual({ "fix_prs@": [mode, mode, "{}"] });
    expect(db.prepare("SELECT sail_limits_json AS v FROM machines").all()).toEqual([{ v: '{"maxConcurrent":2}' }]);
    expect(db.prepare("SELECT board_id, sail_limits_json AS v FROM machine_boards ORDER BY board_id").all()).toEqual([
      { board_id: "home", v: null },
      { board_id: "work", v: '{"maxConcurrent":2}' },
    ]);
  });
});
