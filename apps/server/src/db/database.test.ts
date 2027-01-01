import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
// The migrations before 069 are checked at the schema they left, with the names it had.
import { SCHEMA_BEFORE_SAIL } from "../test/boardBeforeSail.ts";
import { DISK_TEST_TIMEOUT, PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { onRollback, openDatabase, readTransaction, transaction } from "./database.ts";

describe("migrations", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
    vi.restoreAllMocks();
  });

  it("gives each migration file a number of its own", () => {
    // A code migration shares its number with the file it goes with.
    // In the order of their names, which readdir needn't keep.
    const files = readdirSync(fileURLToPath(new URL("./migrations/", import.meta.url))).toSorted();
    const numbers = files.map((name) => name.slice(0, 3));
    // But 036 and 086: databases, backups and board files know each by its name, so they keep it. Both of a number
    // apply, in the order of their names.
    expect(numbers.filter((n, i) => numbers.indexOf(n) !== i)).toEqual(["036", "086"]);
  });

  it("closes a file that is no database, which Windows would keep from being replaced", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    writeFileSync(path, "this is no database, whatever it is named");
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => openDatabase(path)).toThrow(/not a database/);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("seeds the task number counter from existing tasks", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const db = openDatabase(path);
    // Rewind to before 003 with a task already numbered 41, as an upgraded install would be.
    db.exec(`
      DROP TABLE counters;
      DELETE FROM migrations WHERE name = '003_task_number_counter.sql';
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '', '');
      INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
        VALUES ('t', 41, 'p', 'T', 'backlog', 'a0', 'user', '', '', '');
    `);
    db.close();

    const reopened = openDatabase(path);
    const row = reopened.prepare("SELECT value FROM counters WHERE name = 'task_number'").get() as { value: number };
    reopened.close();
    expect(row.value).toBe(41);
  });

  // It runs every migration on a database file, which has taken over 15s on a busy Windows runner.
  it("renames the idea status to backlog without losing child rows", { timeout: DISK_TEST_TIMEOUT }, () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    // Build the database as it stood before 006, the way an upgraded install has it.
    const old = new DatabaseSync(path);
    old.exec("PRAGMA foreign_keys = ON");
    old.exec("CREATE TABLE migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const migrationsDir = fileURLToPath(new URL("./migrations/", import.meta.url));
    for (const file of readdirSync(migrationsDir).sort()) {
      if (file >= "006") break;
      old.exec(readFileSync(join(migrationsDir, file), "utf8"));
      old.prepare("INSERT INTO migrations (name, applied_at) VALUES (?, '')").run(file);
    }
    old.exec(`
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '', '');
      INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
        VALUES ('a', 1, 'p', 'A', 'idea', 'a0', 'user', '', '', ''),
               ('b', 2, 'p', 'B', 'done', 'a0', 'user', '', '', '');
      UPDATE tasks SET resolution = 'completed', resolved_by_task_id = 'b' WHERE id = 'a';
      INSERT INTO plan_phases (id, task_id, title, position, created_at, updated_at) VALUES ('ph', 'a', 'Ph', 'a0', '', '');
      INSERT INTO plan_steps (id, phase_id, task_id, title, status, position, updated_at) VALUES ('st', 'ph', 'a', 'St', 'todo', 'a0', '');
      INSERT INTO task_links (id, task_id, kind, url, created_at) VALUES ('l', 'a', 'url', 'https://example.com', '');
      INSERT INTO task_labels (task_id, label) VALUES ('a', 'ui');
      INSERT INTO task_reviews (id, task_id, round, cycle, status, trigger, opened_by, created_at, updated_at)
        VALUES ('r', 'a', 1, 1, 'submitted', 'manual', 'user', '', '');
      INSERT INTO review_findings (id, review_id, task_id, position, severity, title, status, created_at)
        VALUES ('f', 'r', 'a', 1, 'nit', 'F', 'open', '');
      INSERT INTO task_events (task_id, at, actor, type, payload_json) VALUES
        ('a', '', 'user', 'created', '{"status":"idea"}'),
        ('a', '', 'user', 'status_changed', '{"from":"idea","to":"planned"}'),
        ('b', '', 'user', 'closed', '{"resolution":"wont_do","from":"idea"}'),
        ('a', '', 'user', 'note', '{"text":"idea"}');
    `);
    old.close();

    const db = openDatabase(path, { migrateTo: SCHEMA_BEFORE_SAIL });
    const all = (sql: string) => db.prepare(sql).all();
    expect(all("SELECT id, status, resolved_by_task_id FROM tasks ORDER BY id")).toEqual([
      { id: "a", status: "backlog", resolved_by_task_id: "b" },
      { id: "b", status: "done", resolved_by_task_id: null },
    ]);
    const children = ["plan_phases", "plan_steps", "task_links", "task_labels", "task_reviews", "review_findings"];
    expect(children.map((table) => [table, all(`SELECT * FROM ${table}`).length])).toEqual(
      children.map((table) => [table, 1]),
    );
    expect(all("SELECT payload_json FROM task_events ORDER BY id").map((r) => r.payload_json)).toEqual([
      '{"status":"backlog"}',
      '{"from":"backlog","to":"planned"}',
      '{"resolution":"wont_do","from":"backlog"}',
      '{"text":"idea"}',
    ]);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(() => db.exec("UPDATE tasks SET status = 'idea'")).toThrow(/CHECK/);
    // Foreign keys are enforced again: deleting a task still cascades to its children.
    db.exec("DELETE FROM tasks WHERE id = 'a'");
    expect(all("SELECT * FROM plan_steps")).toEqual([]);
    db.close();
  });

  it("re-classifies stored links that now parse as GitHub-style PRs", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const db = openDatabase(path);
    db.exec(`
      DELETE FROM migrations WHERE name = '008_enterprise_pr_links';
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '', '');
      INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
        VALUES ('t', 1, 'p', 'T', 'backlog', 'a0', 'user', '', '', '');
      INSERT INTO task_links (id, task_id, kind, url, ref_json, created_at) VALUES
        ('ghe', 't', 'url', 'https://ghe.example.com/team/svc/pull/7', NULL, ''),
        ('forced', 't', 'pr', 'https://git.example.org/a/b/pull/2/files', NULL, ''),
        ('dup-url', 't', 'url', 'https://ghe.example.com/team/svc/pull/8', NULL, ''),
        ('dup-pr', 't', 'pr', 'https://ghe.example.com/team/svc/pull/8', NULL, ''),
        ('plain', 't', 'url', 'https://example.com/docs', NULL, ''),
        ('ado', 't', 'pr', 'https://dev.azure.com/o/p/_git/r/pullrequest/3', NULL, '');
    `);
    db.close();

    const reopened = openDatabase(path);
    const rows = reopened.prepare("SELECT id, kind, ref_json FROM task_links ORDER BY id").all();
    reopened.close();
    expect(rows).toEqual([
      { id: "ado", kind: "pr", ref_json: null },
      { id: "dup-pr", kind: "pr", ref_json: '{"host":"ghe.example.com","repo":"team/svc","number":8}' },
      { id: "forced", kind: "pr", ref_json: '{"host":"git.example.org","repo":"a/b","number":2}' },
      { id: "ghe", kind: "pr", ref_json: '{"host":"ghe.example.com","repo":"team/svc","number":7}' },
      { id: "plain", kind: "url", ref_json: null },
    ]);
  });
  describe("ticket systems (036)", () => {
    const before = (setup: string): DatabaseSync => {
      dir = mkdtempSync(join(tmpdir(), "board-db-"));
      const path = join(dir, "board.db");
      const old = openDatabase(path, { migrateTo: "035_task_manual.sql" });
      old.exec(`
        INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '', '');
        INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
          VALUES ('t', 1, 'p', 'T', 'backlog', 'a0', 'user', '', '', '');
        ${setup}
      `);
      old.close();
      return openDatabase(path, { migrateTo: SCHEMA_BEFORE_SAIL });
    };
    const setting = (db: DatabaseSync, key: string): unknown => {
      const row = db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as
        | { value_json: string }
        | undefined;
      return row ? JSON.parse(row.value_json) : undefined;
    };

    it("turns Jira links, imports and settings into a Jira ticket system", () => {
      const db = before(`
        INSERT INTO settings (key, value_json) VALUES
          ('jiraBaseUrl', '"https://jira.example.com/"'),
          ('issueImportJiraTools', '["mcp__atlassian__getJiraIssue","not a rule"]');
        INSERT INTO task_links (id, task_id, kind, url, ref_json, created_at) VALUES
          ('key', 't', 'jira', 'https://jira.example.com/browse/ABC-1', '{"key":"ABC-1"}', ''),
          ('bare', 't', 'jira', 'ABC-2', NULL, ''),
          ('pr', 't', 'pr', 'https://github.com/a/b/pull/1', '{"host":"github.com","repo":"a/b","number":1}', '');
        INSERT INTO task_imports (task_id, source_url, source_kind, status, created_at, updated_at)
          VALUES ('t', 'ABC-1', 'jira', 'done', '', '');
        INSERT INTO task_events (task_id, at, actor, type, payload_json)
          VALUES ('t', '', 'user', 'link_added', '{"kind":"jira","url":"ABC-2"}');
      `);
      expect(db.prepare("SELECT id, kind, ref_json, auto FROM task_links ORDER BY id").all()).toEqual([
        { id: "bare", kind: "ticket", ref_json: '{"system":"jira","key":"ABC-2"}', auto: 0 },
        { id: "key", kind: "ticket", ref_json: '{"system":"jira","key":"ABC-1"}', auto: 0 },
        { id: "pr", kind: "pr", ref_json: '{"host":"github.com","repo":"a/b","number":1}', auto: 0 },
      ]);
      expect(db.prepare("SELECT source_kind, system_id FROM task_imports").all()).toEqual([
        { source_kind: "ticket", system_id: "jira" },
      ]);
      expect(db.prepare("SELECT payload_json FROM task_events").get()).toEqual({
        payload_json: '{"kind":"ticket","url":"ABC-2"}',
      });
      expect(setting(db, "ticketSystems")).toEqual([
        expect.objectContaining({
          id: "jira",
          name: "Jira",
          linkTemplate: "https://jira.example.com/browse/{key}",
          autoLink: false,
          importTools: ["mcp__atlassian__getJiraIssue"],
        }),
      ]);
      expect(setting(db, "jiraBaseUrl")).toBeUndefined();
      expect(setting(db, "issueImportJiraTools")).toBeUndefined();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      db.close();
    });

    it("makes a system for Jira links even without a base URL, and none without any Jira data", () => {
      const linked = before(`
        INSERT INTO settings (key, value_json) VALUES ('jiraBaseUrl', 'null'), ('issueImportJiraTools', '[]');
        INSERT INTO task_links (id, task_id, kind, url, ref_json, created_at) VALUES ('k', 't', 'jira', 'ABC-1', '{"key":"ABC-1"}', '');
      `);
      const systems = setting(linked, "ticketSystems") as Array<Record<string, unknown>>;
      expect(systems.map((s) => s.id)).toEqual(["jira"]);
      expect(systems[0]).not.toHaveProperty("linkTemplate");
      linked.close();
      rmSync(dir!, { recursive: true, force: true });

      const unused = before(`INSERT INTO settings (key, value_json) VALUES ('jiraBaseUrl', 'null');`);
      expect(setting(unused, "ticketSystems")).toBeUndefined();
      expect(setting(unused, "jiraBaseUrl")).toBeUndefined();
      unused.close();
    });
  });

  describe("merge ready PRs (043)", () => {
    const before = (setup: string): DatabaseSync => {
      dir = mkdtempSync(join(tmpdir(), "board-db-"));
      const path = join(dir, "board.db");
      const old = openDatabase(path, { migrateTo: "042_task_trash.sql" });
      old.exec(`
        INSERT INTO projects (id, title, position, created_at, updated_at)
          VALUES ('a', 'A', 'a0', '', ''), ('b', 'B', 'a1', '', ''), ('c', 'C', 'a2', '', '');
        ${setup}
      `);
      old.close();
      // Before 044 writes Orchestrate's old budget and timeout into its board row.
      return openDatabase(path, { migrateTo: "043_merge_ready_prs" });
    };
    const row = (db: DatabaseSync, automation: string, kind = "board", id = "") => {
      const found = db
        .prepare(
          "SELECT mode, config_json FROM autopilot_settings WHERE automation = ? AND scope_kind = ? AND scope_id = ?",
        )
        .get(automation, kind, id) as { mode: string; config_json: string } | undefined;
      return found ? { mode: found.mode, config: JSON.parse(found.config_json) as unknown } : undefined;
    };
    const orchestrate = (kind: string, id: string, mode: string, config = "{}") =>
      `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at) VALUES ('${kind}', '${id}', 'orchestrate', '${mode}', '${config}', '');`;

    it("switches Merge ready PRs on with Into main wherever Orchestrate was on with May merge", () => {
      const db = before(
        orchestrate("board", "", "on", '{"everyMinutes":15}') +
          orchestrate("project", "a", "inherit", '{"mayMerge":false}') +
          orchestrate("project", "b", "off"),
      );
      expect(row(db, "merge_epic_prs")).toEqual({ mode: "on", config: { intoMain: true } });
      // On through the board but with May merge off: it keeps not merging into main.
      expect(row(db, "merge_epic_prs", "project", "a")).toEqual({ mode: "inherit", config: { intoMain: false } });
      // Orchestrate was off there, so nothing merged into main: the board's new Into main doesn't reach it.
      expect(row(db, "merge_epic_prs", "project", "b")).toEqual({ mode: "inherit", config: { intoMain: false } });
      expect(row(db, "orchestrate")).toEqual({ mode: "on", config: { everyMinutes: 15 } });
      expect(row(db, "orchestrate", "project", "a")).toEqual({ mode: "inherit", config: {} });
      db.close();
    });

    it("migrates a project of its own, and keeps an explicit Off for Merge ready PRs", () => {
      const db = before(
        orchestrate("board", "", "on", '{"mayMerge":false}') +
          orchestrate("project", "a", "on") +
          orchestrate("project", "b", "inherit", '{"mayMerge":true}') +
          orchestrate("project", "c", "on", '{"mayMerge":true}') +
          `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
             VALUES ('project', 'c', 'merge_epic_prs', 'off', '{}', '');`,
      );
      expect(row(db, "merge_epic_prs")).toBeUndefined();
      // Project a inherits the board's May merge (off); b sets its own (on) and is on through the board.
      expect(row(db, "merge_epic_prs", "project", "a")).toBeUndefined();
      expect(row(db, "merge_epic_prs", "project", "b")).toEqual({ mode: "on", config: { intoMain: true } });
      expect(row(db, "merge_epic_prs", "project", "c")).toEqual({ mode: "off", config: { intoMain: true } });
      db.close();
    });

    it("adds no project row where everything came from the board, so a board Off for Merge ready PRs still holds", () => {
      const db = before(
        orchestrate("board", "", "on") +
          orchestrate("project", "a", "inherit", '{"everyMinutes":10}') +
          `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
             VALUES ('board', '', 'merge_epic_prs', 'off', '{}', '');`,
      );
      expect(row(db, "merge_epic_prs")).toEqual({ mode: "off", config: { intoMain: true } });
      expect(row(db, "merge_epic_prs", "project", "a")).toBeUndefined();
      db.close();
    });

    it("leaves Merge ready PRs alone where Orchestrate was never on", () => {
      const db = before(orchestrate("board", "", "inherit", '{"mayMerge":true}'));
      expect(row(db, "merge_epic_prs")).toBeUndefined();
      db.close();
    });
  });

  describe("reminders and Recurring tasks without switches (047, 048)", () => {
    const before = (setup: string): DatabaseSync => {
      dir = mkdtempSync(join(tmpdir(), "board-db-"));
      const path = join(dir, "board.db");
      const old = openDatabase(path, { migrateTo: "042_task_trash.sql" });
      old.exec(`
        INSERT INTO projects (id, title, position, created_at, updated_at) VALUES
          ('a', 'A', 'a0', '', ''), ('b', 'B', 'a1', '', ''), ('c', 'C', 'a2', '', '');
        INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at, kind)
          VALUES ('e', 1, 'c', 'Epic', 'in_progress', 'a0', 'user', '', '', '', 'epic');
        ${setup}
      `);
      old.close();
      return openDatabase(path, { migrateTo: SCHEMA_BEFORE_SAIL });
    };
    const rule = (id: string, projectId: string) =>
      `INSERT INTO autopilot_recurring (id, project_id, name, schedule_json, enabled, last_due_at, created_at, updated_at)
       VALUES ('${id}', '${projectId}', '${id}', '{}', 1, '', '', '');`;
    const enabled = (db: DatabaseSync) =>
      Object.fromEntries(
        (db.prepare("SELECT id, enabled FROM autopilot_recurring").all() as Array<{ id: string; enabled: number }>).map(
          (r) => [r.id, r.enabled === 1],
        ),
      );
    const settingRow = (scope: string, id: string, automation: string, mode: string) =>
      `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at) VALUES ('${scope}', '${id}', '${automation}', '${mode}', '{}', '');`;

    it("disables the rules of projects where Recurring tasks was effectively off, and drops its settings", () => {
      const db = before(`
        ${rule("ra", "a")} ${rule("rb", "b")} ${rule("rc", "c")}
        ${settingRow("board", "", "recurring", "on")}
        ${settingRow("project", "b", "recurring", "off")}
      `);
      // The board's On reaches a and c; b switched it off for itself.
      expect(enabled(db)).toEqual({ ra: true, rb: false, rc: true });
      expect(db.prepare("SELECT 1 FROM autopilot_settings WHERE automation = 'recurring'").get()).toBeUndefined();
      db.close();
    });

    it("disables every rule when Recurring tasks was on nowhere, and keeps one a project switched on", () => {
      const off = before(`${rule("ra", "a")} ${rule("rb", "b")}`);
      expect(enabled(off)).toEqual({ ra: false, rb: false });
      off.close();
      rmSync(dir!, { recursive: true, force: true });
      const some = before(`${rule("ra", "a")} ${rule("rb", "b")} ${settingRow("project", "a", "recurring", "on")}`);
      expect(enabled(some)).toEqual({ ra: true, rb: false });
      some.close();
    });
  });

  describe("custom automation filters to switches (049)", () => {
    const before = (filters: object, setup: string): DatabaseSync => {
      dir = mkdtempSync(join(tmpdir(), "board-db-"));
      const path = join(dir, "board.db");
      const old = openDatabase(path, { migrateTo: "048_recurring_without_switch" });
      old.exec(`
        INSERT INTO projects (id, title, position, created_at, updated_at) VALUES
          ('a', 'A', 'a0', '', ''), ('b', 'B', 'a1', '', ''), ('c', 'C', 'a2', '', '');
        INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at, kind)
          VALUES ('e', 1, 'a', 'Epic', 'in_progress', 'a0', 'user', '', '', '', 'epic'),
                 ('f', 2, 'b', 'Other epic', 'in_progress', 'a1', 'user', '', '', '', 'epic');
        INSERT INTO autopilot_custom (id, name, trigger_json, filters_json, action_json, armed_at, created_at, updated_at)
          VALUES ('x', 'X', '{"kind":"blocker_finished"}', '${JSON.stringify(filters)}', '{}', '', '', '');
        ${setup}
      `);
      old.close();
      return openDatabase(path, { migrateTo: SCHEMA_BEFORE_SAIL });
    };
    const row = (scope: string, id: string, mode: string, config = "{}") =>
      `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at) VALUES ('${scope}', '${id}', 'custom:x', '${mode}', '${config}', '');`;
    const modes = (db: DatabaseSync) =>
      Object.fromEntries(
        (
          db
            .prepare("SELECT scope_kind, scope_id, mode FROM autopilot_settings WHERE automation = 'custom:x'")
            .all() as Array<{ scope_kind: string; scope_id: string; mode: string }>
        ).map((r) => [`${r.scope_kind}:${r.scope_id}`, r.mode]),
      );
    const filters = (db: DatabaseSync) =>
      JSON.parse(
        (db.prepare("SELECT filters_json FROM autopilot_custom WHERE id = 'x'").get() as { filters_json: string })
          .filters_json,
      ) as unknown;

    it("keeps the labels and leaves the switches alone without a project or epic filter", () => {
      const db = before({ projectIds: [], labels: ["ui"], epicId: null }, row("board", "", "on"));
      expect(filters(db)).toEqual({ labels: ["ui"], epicTasks: true });
      expect(modes(db)).toEqual({ "board:": "on" });
      db.close();
    });

    it("turns a project filter into Only in those projects, each in the state it had", () => {
      const db = before(
        { projectIds: ["a", "b"], labels: [], epicId: null },
        `${row("board", "", "preview")} ${row("project", "b", "on", '{"budgetUsd":2}')} ${row("project", "c", "on")}
         ${row("epic", "f", "off")}`,
      );
      expect(filters(db)).toEqual({ labels: [], epicTasks: true });
      // a followed the board's Preview; b keeps its own On (and config); c was filtered out; f's own Off stays.
      expect(modes(db)).toEqual({
        "board:": "inherit",
        "project:a": "preview",
        "project:b": "on",
        "project:c": "inherit",
        "epic:f": "off",
      });
      expect(
        db.prepare("SELECT config_json FROM autopilot_settings WHERE scope_kind = 'project' AND scope_id = 'b'").get(),
      ).toEqual({ config_json: '{"budgetUsd":2}' });
      db.close();
    });

    it("switches off an epic of a project the filter left out", () => {
      const db = before({ projectIds: ["a"], labels: [], epicId: null }, row("epic", "f", "on"));
      expect(modes(db)).toEqual({ "epic:f": "inherit" });
      db.close();
    });

    it("turns an epic filter into that epic's own setting, everything else off and Tasks in epics off", () => {
      const db = before(
        { projectIds: [], labels: ["ui"], epicId: "e" },
        `${row("board", "", "on")} ${row("project", "b", "preview")} ${row("epic", "f", "on")}`,
      );
      expect(filters(db)).toEqual({ labels: ["ui"], epicTasks: false });
      expect(modes(db)).toEqual({
        "board:": "inherit",
        "project:b": "inherit",
        "epic:f": "inherit",
        "epic:e": "on",
      });
      db.close();
    });

    it("leaves an epic filter off where it never ran: its project off, or left out by the project filter", () => {
      const off = before({ projectIds: [], labels: [], epicId: "e" }, row("project", "b", "on"));
      expect(modes(off)).toEqual({ "project:b": "inherit" });
      off.close();
      rmSync(dir!, { recursive: true, force: true });
      const outside = before({ projectIds: ["b"], labels: [], epicId: "e" }, row("board", "", "on"));
      expect(modes(outside)).toEqual({ "board:": "inherit" });
      outside.close();
    });
  });

  it("drops pairing and the machines' copies of tasks, and keeps each hold and lost hold (087, 088)", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const old = openDatabase(path, { migrateTo: "086_sail_run_ran_on.sql" });
    const at = "2026-12-01T09:00:00.000Z";
    old.exec(`
      INSERT INTO fleet (id, instance_id, name, prefix, routes_json, created_at)
        VALUES ('m1', 'i1', 'engine', 'E', '[]', '${at}');
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '${at}', '${at}');
      INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
        VALUES ('held', 1, 'p', 'Held', 'in_progress', 'a0', 'user', '${at}', '${at}', '${at}'),
               ('lost', 2, 'p', 'Lost', 'in_progress', 'a1', 'user', '${at}', '${at}', '${at}');
      INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id, branch, base_json)
        VALUES ('held', 'm1', '${at}', 7, 'feat/held', '{"title":"Held"}');
      INSERT INTO lost_holds (task_id, machine_id, lost_at, state_json, branch, forked, report_id)
        VALUES ('lost', 'm1', '${at}', '{"title":"Lost"}', 'feat/lost', 1, NULL);
      INSERT INTO held_edits (id, task_id, machine_id, op, args_json, created_at)
        VALUES ('e1', 'held', 'm1', 'add_note', '{"text":"hi"}', '${at}');
      INSERT INTO working_copies (task_id, role, created_at) VALUES ('held', 'held', '${at}');
      INSERT INTO fleet_tokens (id, secret_hash, board_instance_id, board_name, created_at)
        VALUES ('k1', 'hash', 'b1', 'Board', '${at}');
      INSERT INTO fleet_pairing_codes (code_hash, created_at, expires_at) VALUES ('c1', '${at}', '${at}');
    `);
    old.close();

    const db = openDatabase(path);
    const all = (sql: string) => db.prepare(sql).all();
    const gone = [
      "fleet_tokens",
      "fleet_pairing_codes",
      "held_edits",
      "held_intents",
      "replaced_holds",
      "working_copies",
    ];
    expect(all(`SELECT name FROM sqlite_master WHERE name IN (${gone.map((n) => `'${n}'`).join(", ")})`)).toEqual([]);
    expect(all("SELECT id, status FROM tasks ORDER BY number")).toEqual([
      { id: "held", status: "in_progress" },
      { id: "lost", status: "in_progress" },
    ]);
    expect(all("SELECT * FROM task_holds")).toEqual([
      { task_id: "held", machine_id: "m1", held_at: at, after_log_id: 7 },
    ]);
    expect(all("SELECT task_id, machine_id, lost_at FROM lost_holds")).toEqual([
      { task_id: "lost", machine_id: "m1", lost_at: at },
    ]);
    const lostColumns = (all("PRAGMA table_info(lost_holds)") as Array<{ name: string }>).map((c) => c.name);
    expect(lostColumns).not.toContain("state_json");
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
    db.close();
  });

  it("drops the digest, its switches, runs, usage, inbox items and model choice, and keeps the rest (092)", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const old = openDatabase(path, { migrateTo: "089_machine_reports.sql" });
    const at = "2026-12-01T09:00:00.000Z";
    old.exec(`
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p1', 'P', 0, '${at}', '${at}');
      INSERT INTO sail_digests (id, created_at, period_from, period_to, mode, trigger, body_md)
        VALUES ('d1', '${at}', '${at}', '${at}', 'plain', 'schedule', 'All quiet');
      INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at) VALUES
        ('board', '', 'digest', 'on', '{"time":"09:00"}', '${at}'),
        ('project', 'p1', 'digest', 'off', '{}', '${at}'),
        ('board', '', 'auto_archive', 'on', '{}', '${at}');
      INSERT INTO sail_runs (id, automation, dedupe_key, status, summary, created_at, updated_at) VALUES
        ('r1', 'digest', 'digest:2026-12-01T09:00', 'succeeded', 'Digest', '${at}', '${at}'),
        ('r2', 'auto_archive', 'archive:t1', 'succeeded', 'Archived', '${at}', '${at}');
      INSERT INTO sail_auto_pauses (automation, project_id, paused_at) VALUES
        ('digest', 'p1', '${at}'), ('fix_prs', 'p1', '${at}');
      INSERT INTO session_usage (harness, session_id, source_file, day, model, source, purpose) VALUES
        ('claude-code', 'r1', '', '2026-12-01', 'haiku', 'run_output', 'digest'),
        ('claude-code', 'r2', '', '2026-12-01', 'haiku', 'run_output', 'review');
      INSERT INTO notifications (id, kind, title, body, dedupe_key, created_at) VALUES
        ('n1', 'sail_notice', 'Digest of what changed', '', 'digest:d1', '${at}'),
        ('n2', 'sail_notice', 'Other', '', 'other:1', '${at}');
      INSERT OR REPLACE INTO settings (key, value_json)
        VALUES ('operationModels', '{"digest":{"tier":"deep"},"improve":{"tier":"light"}}');
    `);
    old.close();

    const db = openDatabase(path);
    const column = (sql: string) => (db.prepare(sql).all() as Array<Record<string, unknown>>).map((r) => r.v);
    expect(column("SELECT name AS v FROM sqlite_master WHERE name = 'sail_digests'")).toEqual([]);
    expect(column("SELECT automation AS v FROM sail_settings")).toEqual(["auto_archive"]);
    expect(column("SELECT id AS v FROM sail_runs")).toEqual(["r2"]);
    expect(column("SELECT automation AS v FROM sail_auto_pauses")).toEqual(["fix_prs"]);
    expect(column("SELECT id AS v FROM notifications")).toEqual(["n2"]);
    expect(column("SELECT purpose AS v FROM session_usage")).toEqual(["review"]);
    expect(column("SELECT value_json AS v FROM settings WHERE key = 'operationModels'")).toEqual([
      '{"improve":{"tier":"light"}}',
    ]);
    db.close();
  });

  it("makes each folder project's key its machine's row of the map of folders, unless the machine is gone (097)", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const old = openDatabase(path, { migrateTo: "093_activity_reports.sql" });
    const at = "2026-12-01T09:00:00.000Z";
    old.exec(`
      INSERT INTO fleet (id, instance_id, name, prefix, routes_json, created_at)
        VALUES ('m1', 'i1', 'engine', 'E', '[]', '${at}');
      INSERT INTO projects (id, title, position, created_at, updated_at, machine_id, machine_folder, machine_folder_key,
        machine_folder_remote) VALUES
        ('notes', 'Notes', 0, '${at}', '${at}', 'm1', '/home/me/notes', '/home/me/notes', 'github.com/me/notes'),
        ('gone', 'Gone', 1, '${at}', '${at}', 'removed', '/home/me/gone', '/home/me/gone', NULL),
        ('app', 'App', 2, '${at}', '${at}', NULL, NULL, NULL, NULL);
    `);
    old.close();

    const db = openDatabase(path);
    expect(db.prepare("SELECT * FROM project_folders").all()).toEqual([
      {
        project_id: "notes",
        machine_id: "m1",
        path: "/home/me/notes",
        remote: "github.com/me/notes",
        state: "ready",
        seen_at: null,
      },
    ]);
    // The key stays on the project, as agents name it.
    expect(db.prepare("SELECT machine_folder AS v FROM projects WHERE id = 'notes'").get()).toEqual({
      v: "/home/me/notes",
    });
    db.close();
  });

  it("drops the drafts agents wrote and keeps the custom automations (101)", () => {
    dir = mkdtempSync(join(tmpdir(), "board-db-"));
    const path = join(dir, "board.db");
    const old = openDatabase(path, { migrateTo: "100_no_passed_session_requests.sql" });
    const at = "2026-12-01T09:00:00.000Z";
    old.exec(`
      INSERT INTO sail_drafts (id, bundle_json, note, created_by, created_at, expires_at)
        VALUES ('d1', '{}', '', 'claude-code', '${at}', '${at}');
      INSERT INTO sail_custom (id, name, trigger_json, action_json, armed_at, created_at, updated_at)
        VALUES ('c1', 'Ping', '{}', '{}', '${at}', '${at}', '${at}');
    `);
    old.close();

    const db = openDatabase(path);
    const column = (sql: string) => (db.prepare(sql).all() as Array<Record<string, unknown>>).map((r) => r.v);
    expect(column("SELECT name AS v FROM sqlite_master WHERE tbl_name = 'sail_drafts'")).toEqual([]);
    expect(column("SELECT id AS v FROM sail_custom")).toEqual(["c1"]);
    db.close();
  });
});

describe("commits", () => {
  it(
    "are synced to disk on a real board, which the suite's setup file turns off",
    () => {
      // The suite runs with fastCommits.ts, so only a process without it shows what a real board gets.
      const dir = mkdtempSync(join(tmpdir(), "board-db-"));
      try {
        const script = `const { openDatabase } = await import(process.argv[1]);
          const db = openDatabase(process.argv[2]);
          process.stdout.write(JSON.stringify(db.prepare("PRAGMA synchronous").get()));
          db.close();`;
        const out = execFileSync(
          process.execPath,
          ["--input-type=module", "-e", script, new URL("./database.ts", import.meta.url).href, join(dir, "board.db")],
          { encoding: "utf8" },
        );
        // 2 is FULL.
        expect(JSON.parse(out)).toEqual({ synchronous: 2 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("undoing what a write changed beside the database", () => {
  const memory = () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (v TEXT)");
    return db;
  };

  it("runs every undo, latest first, when one throws, and throws the write's own error", () => {
    const db = memory();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const ran: string[] = [];
    const failing = new Error("the write failed");
    expect(() =>
      transaction(db, () => {
        onRollback(db, () => ran.push("first"));
        onRollback(db, () => {
          throw new Error("an undo failed");
        });
        onRollback(db, () => ran.push("last"));
        throw failing;
      }),
    ).toThrow(failing);
    expect(ran).toEqual(["last", "first"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("an undo failed"));
  });

  it("runs the undos outside the write, so one that writes is a write of its own", () => {
    const db = memory();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const insert = (v: string) => db.prepare("INSERT INTO t (v) VALUES (?)").run(v);
    expect(() =>
      transaction(db, () => {
        onRollback(db, () => insert("undone"));
        // An undo's own write that fails halfway is rolled back as a whole, as any write is.
        onRollback(db, () =>
          transaction(db, () => {
            insert("half");
            throw new Error("the undo failed");
          }),
        );
        insert("rolled back");
        throw new Error("the write failed");
      }),
    ).toThrow("the write failed");
    expect(db.prepare("SELECT v FROM t").all()).toEqual([{ v: "undone" }]);
  });

  it("keeps nothing a read registered for a later write that fails", () => {
    const db = memory();
    const ran: string[] = [];
    readTransaction(db, () => onRollback(db, () => ran.push("read")));
    expect(() =>
      transaction(db, () => {
        throw new Error("the write failed");
      }),
    ).toThrow("the write failed");
    expect(ran).toEqual([]);
  });

  it("undoes, and throws SQLite's own error, when SQLite rolled the write back by itself", () => {
    const db = memory();
    const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    db.exec(`PRAGMA max_page_count = ${pages}`);
    const ran: string[] = [];
    expect(() =>
      transaction(db, () => {
        onRollback(db, () => ran.push("undone"));
        db.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(2_000_000));
      }),
    ).toThrow(/full/i);
    expect(ran).toEqual(["undone"]);
  });
});
