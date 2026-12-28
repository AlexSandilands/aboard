import { taskLabel, type LostLink } from "@repo/contracts";
import type { SQLInputValue } from "node:sqlite";
import type { Db } from "../db/database.ts";
import { AppError } from "../errors.ts";

// Reads everything a move takes along, as the database has it: one project with its tasks (ADR 0040), or a set of tasks
// without their projects (ADR 0059). What the other board does with it (numbers, a project already there, switches off)
// is decided by `plan.ts`.

/** A row as SQLite gives it: the tables a move reads hold no blobs. */
export type Row = Record<string, string | number | null>;

/** The tables a move writes on the other board, in the order it writes them: parents first. */
export const MOVED_TABLES = [
  "projects",
  "tasks",
  "task_relations",
  "plan_phases",
  "plan_steps",
  "task_links",
  "task_attachments",
  "task_labels",
  "task_reviews",
  "review_findings",
  "attention_dismissals",
  "logbook_entries",
  "notifications",
  "task_imports",
  "task_session_requests",
  "sail_recurring",
  "sail_settings",
  "sail_runs",
  "sail_auto_pauses",
  "sail_machines",
  "sail_work",
  "repo_pr_reviews",
  "lost_holds",
  "task_fences",
  "start_grants",
  "session_usage",
  "session_usage_cursor",
  "session_usage_thread",
] as const;
export type MovedTable = (typeof MOVED_TABLES)[number];

/** A link between a task that moves and one that stays: blocks, closed by, or the epic it is in. */
export interface CrossLink {
  kind: LostLink["kind"];
  /** The task that moves, and the one that stays. */
  taskId: string;
  otherId: string;
}

export interface MovingRows {
  /** Whether a project moves with all of its tasks; else single tasks do, and their projects stay. */
  whole: boolean;
  /** The project that moves, or those the tasks come from. */
  projects: Row[];
  /** What moves, as messages and records name it: the project's title, `#12 Title`, or `3 tasks`. */
  title: string;
  taskIds: ReadonlySet<string>;
  rows: Record<MovedTable, Row[]>;
  /** Label colours of its tasks' labels. */
  labelColors: Row[];
  crossLinks: CrossLink[];
}

const all = (db: Db, sql: string, ...params: SQLInputValue[]): Row[] => db.prepare(sql).all(...params) as Row[];

/** `IN (…)` over a list, as one JSON parameter. */
const IN = "IN (SELECT value FROM json_each(?))";

/** Reads the project `projectId` of `db` and all that is its, in one read. Throws NOT_FOUND for no such project. */
export function collectProject(db: Db, projectId: string): MovingRows {
  const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as Row | undefined;
  if (!project) throw new AppError("NOT_FOUND", `There's no project ${projectId} on this board`);
  const tasks = all(db, "SELECT * FROM tasks WHERE project_id = ? ORDER BY number_prefix, number", projectId);
  const T = JSON.stringify(tasks.map((t) => String(t.id)));
  const own = (table: string, order: string) =>
    all(db, `SELECT * FROM ${table} WHERE project_id = ? ORDER BY ${order}`, projectId);
  const { rows, ...rest } = collectOf(
    db,
    tasks,
    all(
      db,
      `SELECT * FROM sail_runs WHERE task_id ${IN} OR (task_id IS NULL AND project_id = ?) ORDER BY created_at, id`,
      T,
      projectId,
    ),
  );
  return {
    whole: true,
    projects: [project],
    title: String(project.title),
    ...rest,
    rows: {
      ...rows,
      projects: [project],
      sail_recurring: own("sail_recurring", "created_at, id"),
      sail_settings: all(
        db,
        `SELECT * FROM sail_settings WHERE (scope_kind = 'project' AND scope_id = ?) OR (scope_kind = 'epic' AND scope_id ${IN})
         ORDER BY scope_kind, scope_id, automation`,
        projectId,
        T,
      ),
      sail_auto_pauses: own("sail_auto_pauses", "automation"),
      sail_machines: own("sail_machines", "automation"),
      sail_work: own("sail_work", "automation"),
      repo_pr_reviews: own("repo_pr_reviews", "host, repo, number"),
    },
  };
}

/**
 * Reads the tasks `ids` of `db` that are there, the trash's too, and all that is theirs. What is their projects' stays:
 * recurring tasks, Sail switches, pauses and machines, and runs without a task.
 */
export function collectTasks(db: Db, ids: readonly string[]): MovingRows {
  const tasks = all(
    db,
    `SELECT * FROM tasks WHERE id ${IN} ORDER BY number_prefix, number`,
    JSON.stringify([...new Set(ids)]),
  );
  const T = JSON.stringify(tasks.map((t) => String(t.id)));
  const { rows, ...rest } = collectOf(
    db,
    tasks,
    all(db, `SELECT * FROM sail_runs WHERE task_id ${IN} ORDER BY created_at, id`, T),
  );
  const [only] = tasks;
  return {
    whole: false,
    projects: all(
      db,
      `SELECT * FROM projects WHERE id ${IN} ORDER BY position, id`,
      JSON.stringify([...new Set(tasks.map((t) => String(t.project_id)))]),
    ),
    title: tasks.length === 1 ? named(only!) : `${tasks.length} tasks`,
    ...rest,
    rows: { ...rows, repo_pr_reviews: prReviewsOf(db, tasks) },
  };
}

/** `#12 Title`. */
export const named = (row: Row): string =>
  `${taskLabel({ number: Number(row.number), numberPrefix: String(row.number_prefix ?? "") })} ${String(row.title)}`;

/** What is the tasks' own, whatever moves with them: a table no task has rows in is empty. */
function collectOf(
  db: Db,
  tasks: Row[],
  runs: Row[],
): Pick<MovingRows, "taskIds" | "rows" | "labelColors" | "crossLinks"> {
  const ids = tasks.map((t) => String(t.id));
  const taskIds = new Set(ids);
  const T = JSON.stringify(ids);
  const byTask = (table: string, order: string) =>
    all(db, `SELECT * FROM ${table} WHERE task_id ${IN} ORDER BY ${order}`, T);

  const relations = all(
    db,
    `SELECT * FROM task_relations WHERE blocker_id ${IN} OR blocked_id ${IN} ORDER BY created_at`,
    T,
    T,
  );
  const crossLinks: CrossLink[] = [];
  for (const t of tasks) {
    const epic = t.parent_id;
    if (typeof epic === "string" && !taskIds.has(epic))
      crossLinks.push({ kind: "epic", taskId: String(t.id), otherId: epic });
  }
  for (const r of relations) {
    const blocker = String(r.blocker_id);
    const blocked = String(r.blocked_id);
    if (taskIds.has(blocker) && !taskIds.has(blocked))
      crossLinks.push({ kind: "blocks", taskId: blocker, otherId: blocked });
    if (!taskIds.has(blocker) && taskIds.has(blocked)) {
      crossLinks.push({ kind: "blocked-by", taskId: blocked, otherId: blocker });
    }
  }
  for (const t of tasks) {
    const by = t.resolved_by_task_id;
    if (typeof by === "string" && !taskIds.has(by))
      crossLinks.push({ kind: "closed-by", taskId: String(t.id), otherId: by });
  }
  // Every task that stays, one of the same project too when that stays.
  for (const other of all(
    db,
    `SELECT id, resolved_by_task_id FROM tasks WHERE resolved_by_task_id ${IN} AND id NOT ${IN} ORDER BY number_prefix, number`,
    T,
    T,
  )) {
    crossLinks.push({ kind: "closes", taskId: String(other.resolved_by_task_id), otherId: String(other.id) });
  }

  const usage = usageOf(db, taskIds, runs);
  const labels = byTask("task_labels", "task_id, label");

  return {
    taskIds,
    rows: {
      projects: [],
      tasks,
      task_relations: relations.filter((r) => taskIds.has(String(r.blocker_id)) && taskIds.has(String(r.blocked_id))),
      plan_phases: byTask("plan_phases", "task_id, position, id"),
      plan_steps: byTask("plan_steps", "task_id, position, id"),
      task_links: byTask("task_links", "task_id, created_at, rowid"),
      task_attachments: byTask("task_attachments", "task_id, created_at, rowid"),
      task_labels: labels,
      task_reviews: byTask("task_reviews", "task_id, round"),
      review_findings: byTask("review_findings", "task_id, review_id, position"),
      attention_dismissals: byTask("attention_dismissals", "task_id, key"),
      logbook_entries: byTask("logbook_entries", "id"),
      notifications: byTask("notifications", "created_at, id"),
      task_imports: byTask("task_imports", "task_id"),
      task_session_requests: byTask("task_session_requests", "created_at, id"),
      sail_recurring: [],
      sail_settings: [],
      sail_runs: runs,
      sail_auto_pauses: [],
      sail_machines: [],
      sail_work: [],
      repo_pr_reviews: [],
      lost_holds: byTask("lost_holds", "task_id, machine_id"),
      task_fences: byTask("task_fences", "task_id"),
      start_grants: byTask("start_grants", "task_id, machine_id"),
      session_usage: usage.rows,
      session_usage_cursor: usage.cursors,
      session_usage_thread: usage.threads,
    },
    labelColors: all(
      db,
      `SELECT * FROM label_colors WHERE label ${IN} ORDER BY label`,
      JSON.stringify([...new Set(labels.map((l) => String(l.label)))]),
    ),
    crossLinks,
  };
}

/** What Review PRs keeps of the pull requests the tasks have, but not of one a task that stays has too. */
function prReviewsOf(db: Db, tasks: readonly Row[]): Row[] {
  const taskIds = new Set(tasks.map((t) => String(t.id)));
  const reviews = all(
    db,
    `SELECT * FROM repo_pr_reviews WHERE project_id ${IN} ORDER BY host, repo, number`,
    JSON.stringify([...new Set(tasks.map((t) => String(t.project_id)))]),
  );
  if (reviews.length === 0) return [];
  const key = (host: unknown, repo: unknown, number: unknown) =>
    `${String(host)}/${String(repo).toLowerCase()}#${Number(number)}`;
  const mine = new Set<string>();
  const theirs = new Set<string>();
  const add = (taskId: unknown, pr: string) => (taskIds.has(String(taskId)) ? mine : theirs).add(pr);
  for (const link of all(
    db,
    `SELECT task_id, json_extract(ref_json, '$.host') AS host, json_extract(ref_json, '$.repo') AS repo,
            json_extract(ref_json, '$.number') AS number
     FROM task_links WHERE kind = 'pr' AND ref_json IS NOT NULL`,
  ))
    add(link.task_id, key(link.host, link.repo, link.number));
  // The manual task a hand-off made.
  for (const r of reviews) if (r.task_id !== null) add(r.task_id, key(r.host, r.repo, r.number));
  return reviews.filter((r) => {
    const pr = key(r.host, r.repo, r.number);
    return mine.has(pr) && !theirs.has(pr);
  });
}

/**
 * The usage of the sessions and threads the moving tasks link and their runs had, and not those a task that stays links
 * too: a board's totals count each session once, so a shared one stays with the board.
 */
function usageOf(
  db: Db,
  taskIds: ReadonlySet<string>,
  runs: readonly Row[],
): { rows: Row[]; cursors: Row[]; threads: Row[] } {
  const links = all(
    db,
    `SELECT task_id, kind, json_extract(ref_json, '$.harness') AS harness,
            lower(json_extract(ref_json, '$.sessionId')) AS session_id, json_extract(ref_json, '$.threadId') AS thread_id
     FROM task_links WHERE kind IN ('agent_session', 't3_thread')`,
  );
  const sessionKey = (harness: unknown, session: unknown) => `${String(harness)}\n${String(session).toLowerCase()}`;
  const mapped = all(db, "SELECT * FROM session_usage_thread");
  const sessionsOfThread = (thread: string) =>
    mapped.filter((m) => m.thread_id === thread).map((m) => sessionKey(m.harness, m.session_id));
  const keysOf = (mine: boolean) => {
    const sessions = new Set<string>();
    const threads = new Set<string>();
    for (const link of links) {
      if (taskIds.has(String(link.task_id)) !== mine) continue;
      if (link.kind === "agent_session" && link.session_id) sessions.add(sessionKey(link.harness, link.session_id));
      if (link.kind === "t3_thread" && typeof link.thread_id === "string") {
        threads.add(link.thread_id);
        sessions.add(sessionKey("t3", link.thread_id));
        for (const key of sessionsOfThread(link.thread_id)) sessions.add(key);
      }
    }
    return { sessions, threads };
  };
  const mine = keysOf(true);
  const theirs = keysOf(false);
  const sessions = new Set([...mine.sessions].filter((k) => !theirs.sessions.has(k)));
  const threads = new Set([...mine.threads].filter((t) => !theirs.threads.has(t)));
  // A run's own: its session, and the run itself for output it reported with no session of its own.
  const runSessions = new Set(
    runs.flatMap((r) => [String(r.id).toLowerCase(), ...(r.session_id ? [String(r.session_id).toLowerCase()] : [])]),
  );
  const usage = all(db, "SELECT * FROM session_usage ORDER BY harness, session_id, source_file, day, model");
  for (const r of usage) {
    const key = sessionKey(r.harness, r.session_id);
    if (runSessions.has(String(r.session_id).toLowerCase()) && !theirs.sessions.has(key)) sessions.add(key);
  }
  const rows = usage.filter(
    (r) =>
      sessions.has(sessionKey(r.harness, r.session_id)) || (typeof r.task_id === "string" && taskIds.has(r.task_id)),
  );
  const cursors = all(db, "SELECT * FROM session_usage_cursor ORDER BY harness, session_id, source_file").filter((c) =>
    sessions.has(sessionKey(c.harness, c.session_id)),
  );
  return { rows, cursors, threads: mapped.filter((m) => threads.has(String(m.thread_id))) };
}
