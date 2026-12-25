import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDatabase } from "./database.ts";
import { openServerDatabase } from "./serverDatabase.ts";
import { BEFORE_NO_LAST_PLACES } from "../test/oldServerDatabase.ts";

const undo: Array<() => void> = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

const AT = "2026-01-01T00:00:00.000Z";
const AGENT = { kind: "agent", prompt: "Go" };

/** Three automations on a task and one on a schedule: one picks its own model in its action, one in its settings. */
function seed(db: Db, operationModels: unknown): void {
  db.prepare("INSERT INTO settings (key, value_json) VALUES ('operationModels', ?)").run(
    JSON.stringify(operationModels),
  );
  const custom = (id: string, trigger: string, action: object) =>
    db
      .prepare(
        "INSERT INTO sail_custom (id, name, trigger_json, action_json, armed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, id, JSON.stringify({ kind: trigger }), JSON.stringify(action), AT, AT, AT);
  custom("plain", "task_created", AGENT);
  custom("switched", "task_created", { ...AGENT, model: "inherit" });
  custom("own-action", "task_created", { ...AGENT, model: { tier: "light" } });
  custom("own-config", "task_created", AGENT);
  custom("script", "task_created", { kind: "shell", command: "true" });
  custom("weekly", "schedule", AGENT);
  const row = (id: string, mode: string, config: object) =>
    db
      .prepare(
        "INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at) VALUES ('board', '', ?, ?, ?, ?)",
      )
      .run(`custom:${id}`, mode, JSON.stringify(config), AT);
  row("switched", "on", { modelChoice: "inherit", timeoutMinutes: 5 });
  row("own-config", "preview", { modelChoice: { tier: "standard" } });
}

const settingsOf = (db: Db) => {
  const rows = db
    .prepare("SELECT automation, mode, config_json FROM sail_settings ORDER BY automation")
    .all() as Array<{
    automation: string;
    mode: string;
    config_json: string;
  }>;
  const stored = db.prepare("SELECT value_json FROM settings WHERE key = 'operationModels'").get() as
    | { value_json: string }
    | undefined;
  return {
    models: stored && JSON.parse(stored.value_json),
    automations: Object.fromEntries(
      rows.map((r) => [r.automation, { mode: r.mode, config: JSON.parse(r.config_json) }]),
    ),
  };
};

function board(models: unknown) {
  const db = openDatabase(":memory:", { migrateTo: "115_automatic_mcp_provider.sql" });
  undo.push(() => db.close());
  seed(db, models);
  migrate(db);
  return settingsOf(db);
}

function server(models: unknown) {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "server.sqlite");
  const before = openServerDatabase(path);
  seed(before, models);
  before.exec(BEFORE_NO_LAST_PLACES);
  before.exec("PRAGMA user_version = 20");
  before.close();
  const db = openServerDatabase(path);
  undo.push(() => db.close());
  return settingsOf(db);
}

describe.each([
  ["a board's database", board],
  ["the server's database", server],
])("the models of the Operations page, in %s", (_name, migrated) => {
  it("gives each of the user's automations that picked none the one they all had, and drops what has no setting", () => {
    const { models, automations } = migrated({
      customTask: { provider: "codex", model: "gpt-5.5", effort: "high" },
      customDetached: { tier: "deep" },
      launch: { tier: "deep" },
      ask: { tier: "deep" },
      projectChecklist: { tier: "deep" },
      prReview: { tier: "deep" },
    });
    expect(models).toEqual({ prReview: { tier: "deep" } });
    const picked = { provider: "codex", model: "gpt-5.5", effort: "high" };
    expect(automations).toEqual({
      "custom:plain": { mode: "inherit", config: { modelChoice: picked } },
      "custom:switched": { mode: "on", config: { modelChoice: picked, timeoutMinutes: 5 } },
      "custom:own-config": { mode: "preview", config: { modelChoice: { tier: "standard" } } },
      "custom:weekly": { mode: "inherit", config: { modelChoice: { tier: "deep" } } },
    });
  });

  it("changes no automation when there was none for them", () => {
    const { models, automations } = migrated({ customTask: "inherit", orchestrate: { tier: "light" } });
    expect(models).toEqual({ orchestrate: { tier: "light" } });
    expect(Object.keys(automations)).toEqual(["custom:own-config", "custom:switched"]);
  });
});
