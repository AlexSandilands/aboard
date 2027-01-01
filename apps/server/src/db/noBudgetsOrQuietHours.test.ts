import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDatabase } from "./database.ts";
import { openServerDatabase } from "./serverDatabase.ts";
import { BEFORE_CAN_MANAGE } from "../test/oldServerDatabase.ts";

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

/** The model the Operations page had picked for the user's automations. */
const PICKED = { provider: "codex", model: "gpt-5.5", effort: "high" };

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
  // Every kind of a group off, one of a group off, and the news on.
  notifications: {
    muteInQuietHours: false,
    kinds: {
      pr_checks_failing: false,
      pr_changes_requested: false,
      pr_ready: false,
      thread_waiting: false,
      task_unblocked: true,
    },
  },
  operationModels: { customTask: PICKED, customDetached: { tier: "deep" }, prReview: { tier: "deep" } },
  headlessReviewBudgetUsd: 2,
  issueImportBudgetUsd: 1,
  modelPriceOverrides: { "my-model": { input: 1 } },
  modelPriceFetch: false,
  labelsUnused: ["kept"],
});
const SETTINGS_AFTER = {
  sailEngine: { maxConcurrent: 4, agentDefaults: { runner: "headless", timeoutMinutes: 45 } },
  notifications: { switches: { pull_requests: false, news: true } },
  operationModels: { prReview: { tier: "deep" } },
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

/** The user's automations: with no model picked, one picked in its settings, one in its action, and one on a schedule. */
const automation = (id: string, trigger: string, action: object = {}): Row => ({
  id,
  name: id,
  trigger_json: JSON.stringify({ kind: trigger }),
  action_json: JSON.stringify({ kind: "agent", prompt: "Go", ...action }),
  armed_at: AT,
  created_at: AT,
  updated_at: AT,
});
const AUTOMATIONS = [
  automation("plain", "task_created"),
  automation("own", "task_created"),
  automation("action", "task_created", { model: { tier: "light" } }),
  automation("weekly", "schedule"),
];

const LIMITS = JSON.stringify({ maxConcurrent: 2, dailyRunCap: 9, quietHours: { enabled: true } });
/** A machine with a limit of its agents, one that had only quiet hours of its own, and one with no limits. */
const MACHINES = { m1: LIMITS, m2: '{"quietHours":{}}', m3: null };
const MACHINES_AFTER = [
  { id: "m1", limits: '{"maxConcurrent":2}' },
  { id: "m2", limits: null },
  { id: "m3", limits: null },
];
const machine = (id: string, limits: string | null): Row => ({
  id,
  instance_id: id,
  name: id,
  prefix: id,
  routes_json: "[]",
  sail_limits_json: limits,
  created_at: AT,
});

/** What every board's switches are after, and the server's, which has no project's or epic's. */
const switchesAfter = (on: string) => ({
  "fix_prs@": [on, on, '{"timeoutMinutes":30}'],
  "custom:own@": [on, on, '{"modelChoice":{"tier":"standard"}}'],
  // Each of the user's automations that picked no model goes on with the one they all had.
  "custom:plain@": ["inherit", null, JSON.stringify({ modelChoice: PICKED })],
  "custom:weekly@": ["inherit", null, '{"modelChoice":{"tier":"deep"}}'],
});

function seed(db: Db, dryRun: boolean): void {
  const insert = into(db);
  for (const [key, value] of Object.entries(settingsBefore(dryRun))) {
    insert("settings", { key, value_json: JSON.stringify(value) });
  }
  for (const row of AUTOMATIONS) insert("sail_custom", row);
  insert("sail_settings", switchRow("fix_prs", "on", "", '{"budgetUsd":3,"timeoutMinutes":30}'));
  insert("sail_settings", switchRow("custom:own", "on", "", '{"modelChoice":{"tier":"standard"}}'));
}

// Migrations 112, 113 and 116, and the same of the server's database, for a server whose boards share their settings.
describe.each([
  ["what was on stays on", false, "on"],
  ["what Preview everything held back stays in Preview", true, "preview"],
])("without budgets, caps and quiet hours, %s", (_name, dryRun, on) => {
  it("on a board, in every scope, with its notifications and models as they were", () => {
    const db = openDatabase(":memory:", { migrateTo: "111_variables_to_inputs" });
    undo.push(() => db.close());
    const insert = into(db);
    seed(db, dryRun);
    insert("projects", { id: "shop", title: "Shop", position: "a", created_at: AT, updated_at: AT });
    insert("sail_settings", switchRow("review_prs", "on", "shop", '{"budgetUsd":2}'));
    insert("sail_settings", switchRow("orchestrate", "on", "e1"));
    insert("sail_settings", switchRow("custom:plain", "off", "shop"));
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
    for (const [id, limits] of Object.entries(MACHINES)) insert("fleet", machine(id, limits));
    migrate(db);

    expect(settingsOf(db)).toEqual({ providers: [], ...SETTINGS_AFTER });
    expect(switchesOf(db)).toEqual({
      ...switchesAfter(on),
      "review_prs@shop": [on, on, "{}"],
      "orchestrate@e1": [on, on, "{}"],
      "custom:plain@shop": ["off", null, "{}"],
      "start_planned@shop": ["inherit", null, "{}"],
    });
    expect(db.prepare("SELECT enabled FROM sail_recurring").all()).toEqual([{ enabled: dryRun ? 0 : 1 }]);
    expect(db.prepare("SELECT id, sail_limits_json AS limits FROM fleet ORDER BY id").all()).toEqual(MACHINES_AFTER);
  });

  it("in the settings every board of a server shares", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
    undo.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "server.sqlite");
    const before = openServerDatabase(path);
    before.exec(BEFORE_CAN_MANAGE);
    seed(before, dryRun);
    for (const [id, limits] of Object.entries(MACHINES)) {
      into(before)("machines", { ...machine(id, limits), known_as: "k" });
    }
    before.exec("PRAGMA user_version = 16");
    before.close();

    const db = openServerDatabase(path);
    undo.push(() => db.close());
    expect(settingsOf(db)).toEqual(SETTINGS_AFTER);
    expect(switchesOf(db)).toEqual(switchesAfter(on));
    expect(db.prepare("SELECT id, sail_limits_json AS limits FROM machines ORDER BY id").all()).toEqual(MACHINES_AFTER);
  });
});
