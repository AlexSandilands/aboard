import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
// The migrations before 069 are checked at the schema they left, with the names it had.
import { SCHEMA_BEFORE_SAIL } from "../test/boardBeforeSail.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { migrate, onRollback, openDatabase, readTransaction, transaction } from "./database.ts";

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

  // The migrations of the first releases together, each on what it changes: one that loses a row loses it in every backup
  // and board of that time.
  it("brings a board of the first releases to today's schema with every task, link and child row", () => {
    const db = openDatabase(":memory:", { migrateTo: "002_task_resolution.sql" });
    onTestFinished(() => db.close());
    const all = (sql: string) => db.prepare(sql).all();
    db.exec(`
      INSERT INTO projects (id, title, position, created_at, updated_at) VALUES ('p', 'P', 'a0', '', '');
      INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at)
        VALUES ('a', 1, 'p', 'A', 'idea', 'a0', 'user', '', '', ''),
               ('b', 41, 'p', 'B', 'done', 'a0', 'user', '', '', '');
      UPDATE tasks SET resolution = 'completed', resolved_by_task_id = 'b' WHERE id = 'a';
      INSERT INTO plan_phases (id, task_id, title, position, created_at, updated_at) VALUES ('ph', 'a', 'Ph', 'a0', '', '');
      INSERT INTO plan_steps (id, phase_id, task_id, title, status, position, updated_at) VALUES ('st', 'ph', 'a', 'St', 'todo', 'a0', '');
      INSERT INTO task_events (task_id, at, actor, type, payload_json) VALUES
        ('a', '', 'user', 'created', '{"status":"idea"}'),
        ('a', '', 'user', 'status_changed', '{"from":"idea","to":"planned"}'),
        ('b', '', 'user', 'closed', '{"resolution":"wont_do","from":"idea"}'),
        ('a', '', 'user', 'note', '{"text":"idea"}');
      INSERT INTO task_links (id, task_id, kind, url, ref_json, created_at) VALUES
        ('ghe', 'a', 'url', 'https://ghe.example.com/team/svc/pull/7', NULL, ''),
        ('forced', 'a', 'pr', 'https://git.example.org/a/b/pull/2/files', NULL, ''),
        ('dup-url', 'a', 'url', 'https://ghe.example.com/team/svc/pull/8', NULL, ''),
        ('dup-pr', 'a', 'pr', 'https://ghe.example.com/team/svc/pull/8', NULL, ''),
        ('plain', 'a', 'url', 'https://example.com/docs', NULL, ''),
        ('ado', 'a', 'pr', 'https://dev.azure.com/o/p/_git/r/pullrequest/3', NULL, '');
    `);
    migrate(db, "005_task_labels.sql");
    db.exec(`
      INSERT INTO task_labels (task_id, label) VALUES ('a', 'ui');
      INSERT INTO task_reviews (id, task_id, round, cycle, status, trigger, opened_by, created_at, updated_at)
        VALUES ('r', 'a', 1, 1, 'submitted', 'manual', 'user', '', '');
      INSERT INTO review_findings (id, review_id, task_id, position, severity, title, status, created_at)
        VALUES ('f', 'r', 'a', 1, 'nit', 'F', 'open', '');
    `);
    migrate(db, "035_task_manual.sql");
    db.exec(`
      INSERT INTO settings (key, value_json) VALUES
        ('jiraBaseUrl', '"https://jira.example.com/"'),
        ('issueImportJiraTools', '["mcp__atlassian__getJiraIssue","not a rule"]');
      INSERT INTO task_links (id, task_id, kind, url, ref_json, created_at) VALUES
        ('jira-key', 'b', 'jira', 'https://jira.example.com/browse/ABC-1', '{"key":"ABC-1"}', ''),
        ('jira-bare', 'b', 'jira', 'ABC-2', NULL, '');
      INSERT INTO task_imports (task_id, source_url, source_kind, status, created_at, updated_at)
        VALUES ('b', 'ABC-1', 'jira', 'done', '', '');
      INSERT INTO task_events (task_id, at, actor, type, payload_json)
        VALUES ('b', '', 'user', 'link_added', '{"kind":"jira","url":"ABC-2"}');
    `);
    migrate(db);

    expect(all("SELECT id, number, status, resolved_by_task_id FROM tasks ORDER BY id")).toEqual([
      { id: "a", number: 1, status: "backlog", resolved_by_task_id: "b" },
      { id: "b", number: 41, status: "done", resolved_by_task_id: null },
    ]);
    // The next task must not take a number there is.
    expect(all("SELECT value FROM counters WHERE name = 'task_number'")).toEqual([{ value: 41 }]);
    const children = ["plan_phases", "plan_steps", "task_labels", "task_reviews", "review_findings"];
    expect(children.map((table) => [table, all(`SELECT * FROM ${table}`).length])).toEqual(
      children.map((table) => [table, 1]),
    );
    expect(all("SELECT payload_json AS v FROM logbook_entries ORDER BY id").map((r) => r.v)).toEqual([
      '{"status":"backlog"}',
      '{"from":"backlog","to":"planned"}',
      '{"resolution":"wont_do","from":"backlog"}',
      '{"text":"idea"}',
      '{"kind":"ticket","url":"ABC-2"}',
    ]);
    expect(all("SELECT id, kind, ref_json FROM task_links ORDER BY id")).toEqual([
      { id: "ado", kind: "pr", ref_json: null },
      { id: "dup-pr", kind: "pr", ref_json: '{"host":"ghe.example.com","repo":"team/svc","number":8}' },
      { id: "forced", kind: "pr", ref_json: '{"host":"git.example.org","repo":"a/b","number":2}' },
      { id: "ghe", kind: "pr", ref_json: '{"host":"ghe.example.com","repo":"team/svc","number":7}' },
      { id: "jira-bare", kind: "ticket", ref_json: '{"system":"jira","key":"ABC-2"}' },
      { id: "jira-key", kind: "ticket", ref_json: '{"system":"jira","key":"ABC-1"}' },
      { id: "plain", kind: "url", ref_json: null },
    ]);
    expect(all("SELECT source_kind, system_id FROM task_imports")).toEqual([
      { source_kind: "ticket", system_id: "jira" },
    ]);
    const systems = all("SELECT value_json AS v FROM settings WHERE key = 'ticketSystems'");
    expect(JSON.parse(String(systems[0]!.v))).toEqual([
      expect.objectContaining({
        id: "jira",
        linkTemplate: "https://jira.example.com/browse/{key}",
        importTools: ["mcp__atlassian__getJiraIssue"],
      }),
    ]);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
    // Tables were rebuilt with foreign keys off: they are on again, so deleting a task takes its children.
    db.exec("DELETE FROM tasks WHERE id = 'a'");
    expect(all("SELECT * FROM plan_steps")).toEqual([]);
  });

  // Merge ready PRs (043), Recurring tasks without a switch (048) and filters as switches (049).
  it("never lets an automation of the first releases do more than it did, project by project", () => {
    const row = (scope: string, automation: string, mode: string, config = "{}") => {
      const [kind, id] = scope.split(":");
      return `INSERT INTO autopilot_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
        VALUES ('${kind}', '${id ?? ""}', '${automation}', '${mode}', '${config}', '');`;
    };
    /** A board with projects a, b and c, epic e in a and f in b, after all three migrations. */
    const upgraded = (settings: string[], customs: Record<string, object>, customSettings: string[]) => {
      const db = openDatabase(":memory:", { migrateTo: "042_task_trash.sql" });
      onTestFinished(() => db.close());
      const task = (id: string, number: number, project: string) =>
        `('${id}', ${number}, '${project}', 'Epic', 'in_progress', 'a0', 'user', '', '', '', 'epic')`;
      db.exec(`
        INSERT INTO projects (id, title, position, created_at, updated_at)
          VALUES ('a', 'A', 'a0', '', ''), ('b', 'B', 'a1', '', ''), ('c', 'C', 'a2', '', '');
        INSERT INTO tasks (id, number, project_id, title, status, position, created_by, created_at, updated_at, status_changed_at, kind)
          VALUES ${task("e", 1, "a")}, ${task("f", 2, "b")};
        INSERT INTO autopilot_recurring (id, project_id, name, schedule_json, enabled, last_due_at, created_at, updated_at)
          VALUES ('ra', 'a', 'ra', '{}', 1, '', '', ''), ('rb', 'b', 'rb', '{}', 1, '', '', '');
        ${settings.join("\n")}
      `);
      migrate(db, "048_recurring_without_switch");
      for (const [id, filters] of Object.entries(customs)) {
        db.exec(`INSERT INTO autopilot_custom (id, name, trigger_json, filters_json, action_json, armed_at, created_at, updated_at)
          VALUES ('${id}', '${id}', '{"kind":"blocker_finished"}', '${JSON.stringify(filters)}', '{}', '', '', '');`);
      }
      db.exec(customSettings.join("\n"));
      migrate(db, SCHEMA_BEFORE_SAIL);
      const rows = db.prepare("SELECT * FROM autopilot_settings").all() as Array<Record<string, string>>;
      const rules = db.prepare("SELECT id, enabled FROM autopilot_recurring").all() as Array<Record<string, unknown>>;
      const customRows = db.prepare("SELECT id, filters_json FROM autopilot_custom").all() as Array<
        Record<string, string>
      >;
      return {
        /** One automation's mode in each scope that has a row, and whether it may merge into main there. */
        modes: (automation: string) =>
          Object.fromEntries(
            rows
              .filter((r) => r.automation === automation)
              .map((r) => {
                const intoMain = (JSON.parse(r.config_json!) as { intoMain?: boolean }).intoMain;
                const scope = r.scope_id ? `${r.scope_kind}:${r.scope_id}` : r.scope_kind;
                return [scope, intoMain === undefined ? r.mode : `${r.mode}, into main ${intoMain}`];
              }),
          ),
        rules: Object.fromEntries(rules.map((r) => [r.id, r.enabled === 1])),
        filters: Object.fromEntries(customRows.map((r) => [r.id, JSON.parse(r.filters_json!) as unknown])),
      };
    };

    const onBoard = upgraded(
      [
        row("board", "orchestrate", "on", '{"everyMinutes":15}'),
        row("project:a", "orchestrate", "inherit", '{"mayMerge":false}'),
        row("project:b", "orchestrate", "off"),
        row("project:c", "orchestrate", "on", '{"mayMerge":true}'),
        row("project:c", "merge_epic_prs", "off"),
        row("board", "recurring", "on"),
        row("project:b", "recurring", "off"),
      ],
      {
        everywhere: { projectIds: [], labels: ["ui"], epicId: null },
        projects: { projectIds: ["a", "b"], labels: [], epicId: null },
        epic: { projectIds: [], labels: ["ui"], epicId: "e" },
        outside: { projectIds: ["b"], labels: [], epicId: "e" },
      },
      [
        row("board", "custom:everywhere", "on"),
        row("board", "custom:projects", "preview"),
        row("project:b", "custom:projects", "on"),
        row("project:c", "custom:projects", "on"),
        row("epic:f", "custom:projects", "off"),
        row("board", "custom:epic", "on"),
        row("project:b", "custom:epic", "preview"),
        row("epic:f", "custom:epic", "on"),
        row("board", "custom:outside", "on"),
      ],
    );
    expect(onBoard.modes("merge_epic_prs")).toEqual({
      board: "on, into main true",
      // On through the board with May merge off, and off: neither merged into main.
      "project:a": "inherit, into main false",
      "project:b": "inherit, into main false",
      // The user's own Off for Merge ready PRs.
      "project:c": "off, into main true",
    });
    expect(onBoard.rules).toEqual({ ra: true, rb: false });
    expect(onBoard.modes("recurring")).toEqual({});
    expect(onBoard.filters).toEqual({
      everywhere: { labels: ["ui"], epicTasks: true },
      projects: { labels: [], epicTasks: true },
      epic: { labels: ["ui"], epicTasks: false },
      outside: { labels: [], epicTasks: false },
    });
    expect(onBoard.modes("custom:everywhere")).toEqual({ board: "on" });
    // a followed the board's Preview and b keeps its own On; c was filtered out.
    expect(onBoard.modes("custom:projects")).toEqual({
      board: "inherit",
      "project:a": "preview",
      "project:b": "on",
      "project:c": "inherit",
      "epic:f": "off",
    });
    expect(onBoard.modes("custom:epic")).toEqual({
      board: "inherit",
      "project:b": "inherit",
      "epic:f": "inherit",
      "epic:e": "on",
    });
    // Its epic is in a project its filter left out, so it never ran.
    expect(onBoard.modes("custom:outside")).toEqual({ board: "inherit" });

    const inProjects = upgraded(
      [
        row("board", "orchestrate", "on", '{"mayMerge":false}'),
        row("project:a", "orchestrate", "on"),
        row("project:b", "orchestrate", "inherit", '{"mayMerge":true}'),
        row("project:a", "recurring", "on"),
      ],
      { projects: { projectIds: ["a"], labels: [], epicId: null } },
      [row("epic:f", "custom:projects", "on")],
    );
    expect(inProjects.modes("merge_epic_prs")).toEqual({ "project:b": "on, into main true" });
    expect(inProjects.rules).toEqual({ ra: true, rb: false });
    expect(inProjects.modes("custom:projects")).toEqual({ "epic:f": "inherit" });

    const offOnBoard = upgraded([row("board", "orchestrate", "on"), row("board", "merge_epic_prs", "off")], {}, []);
    expect(offOnBoard.modes("merge_epic_prs")).toEqual({ board: "off, into main true" });
    expect(offOnBoard.rules).toEqual({ ra: false, rb: false });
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
