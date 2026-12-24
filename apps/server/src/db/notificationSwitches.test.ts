import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, NotificationKind } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDatabase } from "./database.ts";
import { BEFORE_CAN_MANAGE } from "../test/oldServerDatabase.ts";
import { openServerDatabase, SERVER_SCHEMA_VERSION } from "./serverDatabase.ts";

const undo: Array<() => void> = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

const store = (db: Db, kinds: Record<string, boolean>) =>
  db
    .prepare("INSERT INTO settings (key, value_json) VALUES ('notifications', ?)")
    .run(JSON.stringify({ kinds, popups: true }));
const stored = (db: Db): unknown => {
  const row = db.prepare("SELECT value_json FROM settings WHERE key = 'notifications'").get() as
    | { value_json: string }
    | undefined;
  return row && JSON.parse(row.value_json);
};

function board(kinds: Record<string, boolean> | null): unknown {
  const db = openDatabase(":memory:", { migrateTo: "112_no_budgets_or_quiet_hours.sql" });
  undo.push(() => db.close());
  if (kinds) store(db, kinds);
  migrate(db);
  return stored(db);
}

function server(kinds: Record<string, boolean>): unknown {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-db-`));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "server.sqlite");
  const before = openServerDatabase(path);
  store(before, kinds);
  before.exec(BEFORE_CAN_MANAGE);
  before.exec(`PRAGMA user_version = ${SERVER_SCHEMA_VERSION - 2}`);
  before.close();
  const db = openServerDatabase(path);
  undo.push(() => db.close());
  return stored(db);
}

const all = (on: boolean) => Object.fromEntries(NotificationKind.options.map((kind) => [kind, on]));

describe("a notification switch per kind becomes one per group", () => {
  it("leaves a board that set none alone", () => {
    expect(board(null)).toBeUndefined();
  });

  it.each([
    ["one kind of each group off keeps the group on", { thread_waiting: false, pr_ready: false }, {}],
    [
      "a group with every kind off is off",
      { pr_checks_failing: false, pr_changes_requested: false, pr_ready: false, sail_failed: false, task_quiet: false },
      { pull_requests: false, sail_trouble: false, quiet: false },
    ],
    ["either kind of news on turns the news on", { task_unblocked: true, sail_notice: false }, { news: true }],
    ["news switched off stays off", { task_unblocked: false, sail_notice: false }, {}],
    ["everything on", all(true), { news: true }],
    ["everything off", all(false), { needs_you: false, pull_requests: false, sail_trouble: false, quiet: false }],
  ])("%s", (_, kinds, switches) => {
    expect(board(kinds)).toEqual({ switches });
    expect(server(kinds)).toEqual({ switches });
  });
});
