import { BRAND, TASK_BUNDLE_TABLES } from "@repo/contracts";
import type { Db } from "../db/database.ts";

/** The last schema with Autopilot, Machines and the activity log under those names (migration 069 renamed them). */
export const SCHEMA_BEFORE_SAIL = "068_task_operation_models.sql";

const AT = "2026-12-01T09:00:00.000Z";

/**
 * Fills an empty database at `SCHEMA_BEFORE_SAIL` with a small board that uses every renamed table, column and stored
 * name. Returns nothing: the ids below are what tests look up.
 */
export function seedBoardBeforeSail(db: Db, workspaceRoot: string | null = null): void {
  const insert = (table: string, row: Record<string, string | number | null>): void => {
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
      ...Object.values(row),
    );
  };
  const json = JSON.stringify;
  const times = { created_at: AT, updated_at: AT };

  insert("projects", { id: "p1", title: "Shop", workspace_root: workspaceRoot, position: "a0", ...times });
  insert("task_templates", {
    id: "tpl",
    name: "Weekly check",
    ...times,
  });
  const task = (id: string, number: number, more: Record<string, string | number | null>): void =>
    insert("tasks", {
      id,
      number,
      project_id: "p1",
      title: `Task ${number}`,
      status: "planned",
      position: `a${number}`,
      created_by: "claude-code",
      status_changed_at: AT,
      ...times,
      ...more,
    });
  task("epic", 1, { kind: "epic", title: "Checkout" });
  task("flagged", 2, { autopilot: 1, parent_id: "epic" });
  task("off", 3, { autopilot: 0, created_by: "autopilot" });
  task("plain", 4, {
    template_id: "tpl",
    attention_message: "Look",
    attention_actor: "autopilot",
    attention_requested_at: AT,
  });
  db.prepare("UPDATE counters SET value = 4 WHERE name = 'task_number'").run();

  for (const [type, actor, payload] of [
    ["created", "claude-code", { status: "planned" }],
    ["updated", "claude-code", { fields: ["title", "autopilot"] }],
    ["note", "claude-code", { text: "autopilot stays a word in a note" }],
    ["autopilot_run", "autopilot", { automation: "fix_prs", title: "Fix PRs", status: "failed", summary: "fix PR #7" }],
  ] as const) {
    insert("task_events", { task_id: "flagged", at: AT, actor, type, payload_json: json(payload) });
  }
  insert("attention_dismissals", {
    task_id: "flagged",
    key: "autopilot",
    fingerprint: "Review failed",
    actor: "user",
    dismissed_at: AT,
  });
  insert("task_relations", { blocker_id: "flagged", blocked_id: "off", created_at: AT, actor: "autopilot" });
  insert("task_reviews", {
    id: "r1",
    task_id: "flagged",
    round: 1,
    cycle: 1,
    status: "submitted",
    trigger: "move",
    opened_by: "autopilot",
    reviewer: "autopilot",
    ...times,
  });
  insert("review_findings", {
    id: "f1",
    review_id: "r1",
    task_id: "flagged",
    position: 1,
    severity: "minor",
    title: "A nit",
    status: "fixed",
    resolved_by: "autopilot",
    created_at: AT,
  });

  const settings: Record<string, unknown> = {
    autopilotPaused: true,
    autopilotEngine: { maxRuns: 3, intervalSeconds: 90 },
    autopilotDismissedHints: ["start-here"],
    notifications: { kinds: { autopilot_failed: false, autopilot_notice: true, checks_failed: true }, popups: true },
    savedViews: [{ id: "v1", name: "Flagged", filters: { autopilot: "on", labels: "autopilot" } }],
    customHandoffs: [{ id: "h1", prompt: "Look at mcp__aboard__board_activity for {{task}}." }],
  };
  for (const [key, value] of Object.entries(settings)) insert("settings", { key, value_json: json(value) });

  insert("autopilot_settings", {
    scope_kind: "board",
    scope_id: "",
    automation: "fix_prs",
    mode: "on",
    config_json: json({ rounds: 2, onAutopilotReview: false }),
    updated_at: AT,
  });
  insert("autopilot_settings", {
    scope_kind: "project",
    scope_id: "p1",
    automation: "custom:c1",
    mode: "preview",
    updated_at: AT,
  });
  insert("autopilot_settings", {
    scope_kind: "epic",
    scope_id: "epic",
    automation: "start_planned",
    mode: "on",
    updated_at: AT,
  });
  insert("autopilot_custom", {
    id: "c1",
    name: "Look back",
    trigger_json: json({ kind: "schedule" }),
    armed_at: AT,
    ...times,
    action_json: json({
      kind: "agent",
      prompt: "Look back:\nboard_activity, then retry_autopilot_run where it failed.",
    }),
  });
  insert("autopilot_recurring", {
    id: "rec1",
    project_id: "p1",
    name: "Weekly",
    template_id: "tpl",
    flag_autopilot: 1,
    last_due_at: AT,
    schedule_json: json({ kind: "weekly", days: [1], time: "09:00" }),
    last_task_id: "flagged",
    ...times,
  });
  insert("autopilot_runs", {
    id: "run1",
    automation: "fix_prs",
    task_id: "flagged",
    project_id: "p1",
    dedupe_key: "fix:pr:l1:abc:checks",
    status: "failed",
    summary: "fix PR #7 at abc",
    needs_attention: 1,
    ...times,
  });
  insert("autopilot_auto_pauses", { automation: "fix_prs", project_id: "p1", paused_at: AT, reason: "3 failures" });
  insert("autopilot_digests", {
    id: "d1",
    created_at: AT,
    period_from: AT,
    period_to: AT,
    mode: "plain",
    trigger: "manual",
    body_md: "All quiet",
  });
  insert("autopilot_drafts", {
    id: "dr1",
    bundle_json: json({ automations: [{ action: { kind: "agent", prompt: "Read board_activity first." } }] }),
    created_by: "claude-code",
    created_at: AT,
    expires_at: "2099-01-01T00:00:00Z",
  });
  const notice = (id: string, kind: string, key: string): void =>
    insert("notifications", { id, kind, task_id: "flagged", title: "T", body: "B", dedupe_key: key, created_at: AT });
  notice("n1", "autopilot_failed", "autopilot:run1");
  notice("n2", "autopilot_notice", "autopilot-paused:fix_prs:p1:1");
  notice("n3", "checks_failed", "checks:l1:abc");

  insert("machines", {
    id: "m1",
    instance_id: "0b54f9a4-5c5f-4d52-9c3b-1a5a3f0a7f10",
    name: "engine",
    prefix: "E",
    prefix_fixed: 1,
    routes_json: json([{ kind: "direct", url: "http://100.64.0.9:4318" }]),
    created_at: AT,
    autopilot_limits_json: json({ maxRuns: 2 }),
  });
  insert("machine_sync", { machine_id: "m1", epoch: "e1", applied_log_id: 41 });
  insert("machine_tokens", { id: "t1", secret_hash: "h", board_instance_id: "b", board_name: "desk", created_at: AT });
  insert("machine_pairing_codes", { code_hash: "c", created_at: AT, expires_at: AT });
  insert("task_holds", { task_id: "plain", machine_id: "m1", held_at: AT, after_log_id: 40 });
  const edit = (id: string, op: string, args: unknown[]): void =>
    insert("held_edits", { id, task_id: "plain", machine_id: "m1", op, args_json: json(args), created_at: AT });
  edit("e1", "tasks.update", ["plain", { title: "New", autopilot: true }, "user"]);
  edit("e2", "autopilot.retry", ["run1", "autopilot"]);
  insert("held_intents", {
    id: "i1",
    group_id: "g",
    task_id: "plain",
    target_id: "plain",
    action: "archive",
    actor: "autopilot",
    requested_at: AT,
  });
  insert("runner_state", { key: "autopilot", value: json({ revision: "abc" }) });
  // A runner's own unsent log keeps the format it was written in.
  insert("change_log", {
    version: 2,
    kind: "state",
    task_id: "plain",
    at: AT,
    payload_json: json({ state: { task: { autopilot: true } } }),
  });
}

/** The single-file backup (`dumpFileJson`) the last version before the rename wrote of the board in `db`. */
export function dumpBeforeSail(db: Db): Record<string, unknown> {
  const rows = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  const board = Object.fromEntries(
    [
      "projects",
      "label_colors",
      "counters",
      "task_templates",
      "task_relations",
      "autopilot_settings",
      "autopilot_recurring",
      "autopilot_custom",
      "suggestions",
      "task_transfers",
      "applied_transfers",
      "task_events",
      "session_usage",
      "session_usage_cursor",
      "session_usage_thread",
    ].map((table) => [table, rows(`SELECT * FROM ${table}`)]),
  );
  // Like `EXPORTED_SETTINGS`: Autopilot's pause and dismissed hints stayed on the machine.
  const settings = rows("SELECT * FROM settings WHERE key IN ('autopilotEngine', 'notifications', 'savedViews')");
  const perTask = TASK_BUNDLE_TABLES.map((table) => [table, rows(`SELECT * FROM ${table}`)] as const);
  const tasks = rows("SELECT * FROM tasks ORDER BY number").map((task) => {
    const { ran_on_machine_id: _left, ...kept } = task;
    return {
      task: kept,
      ...Object.fromEntries(perTask.map(([table, all]) => [table, all.filter((row) => row.task_id === task.id)])),
    };
  });
  const counted = { ...board, settings, tasks, ...Object.fromEntries(perTask) };
  const counts = Object.fromEntries(Object.entries(counted).map(([table, all]) => [table, all.length]));
  return {
    manifest: { format: 1, app: BRAND.id, appVersion: "1.0.0", schemaVersion: SCHEMA_BEFORE_SAIL, counts },
    settings,
    ...board,
    tasks,
  };
}
