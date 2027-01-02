import type { SQLInputValue } from "node:sqlite";
import {
  parseTaskNumberRef,
  SAIL_ACTOR,
  SAIL_ALL_RUNS,
  SAIL_REVIEW_PRS,
  SAIL_UNSTICK,
  CHECK_FAILED_KEY_PREFIX,
  FIX_GAVE_UP_KEY_PREFIX,
  FIX_VERDICT_KEY_PREFIX,
  FIX_RESOLVE_KEY_PREFIX,
  HANDOVER_KEY_PREFIX,
  RETRIED_PREFIX,
  reviewRunAnswers,
  SailRunDeferral,
  RunModelRecord,
  type SailRun,
  type SailRunFilter,
  type SailRunStatus,
  type AgentHarness,
} from "@repo/contracts";
import { parseJson } from "../database.ts";
import { jsonList, type Sql } from "./sql.ts";

/** A run, with whether its automation started an agent when it was recorded: null for one from before that was kept. */
export type AgentRun = SailRun & { startsAgent: boolean | null };

/** What an automation's week is counted from: a run without its output, which is long. */
export type WeekRun = Pick<SailRun, "id" | "dedupeKey" | "status" | "dryRun" | "deferred" | "costUsd" | "createdAt">;

interface RunRow {
  id: string;
  automation: string;
  task_id: string | null;
  project_id: string | null;
  dedupe_key: string;
  status: SailRunStatus;
  summary: string;
  dry_run: number;
  runner: string | null;
  session_id: string | null;
  thread_url: string | null;
  worktree_path: string | null;
  cost_usd: number | null;
  detail: string | null;
  exit_code: number | null;
  error: string | null;
  deferred: string | null;
  needs_attention: number;
  dismissed_at: string | null;
  output_json: string | null;
  model_json: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  machine_id: string | null;
  machine_name: string | null;
  checkout_path: string | null;
  sent_to_id: string | null;
  sent_to_name: string | null;
}

const toRun = (r: RunRow): SailRun => ({
  id: r.id,
  automation: r.automation,
  taskId: r.task_id,
  projectId: r.project_id,
  dedupeKey: r.dedupe_key,
  status: r.status,
  summary: r.summary,
  dryRun: r.dry_run === 1,
  runner: r.runner,
  sessionId: r.session_id,
  threadUrl: r.thread_url,
  worktreePath: r.worktree_path,
  costUsd: r.cost_usd,
  detail: r.detail,
  exitCode: r.exit_code,
  error: r.error,
  deferred: SailRunDeferral.safeParse(r.deferred).data ?? null,
  needsAttention: r.needs_attention === 1,
  dismissedAt: r.dismissed_at,
  output: parseJson<Record<string, unknown>>(r.output_json),
  model: RunModelRecord.safeParse(parseJson(r.model_json)).data ?? null,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  updatedAt: r.updated_at,
  machine: r.machine_id ? { id: r.machine_id, name: r.machine_name ?? "" } : null,
  checkoutPath: r.checkout_path,
  sentTo: r.sent_to_id ? { id: r.sent_to_id, name: r.sent_to_name ?? "" } : null,
});

const toRow = (r: SailRun) => ({
  id: r.id,
  automation: r.automation,
  task_id: r.taskId,
  project_id: r.projectId,
  dedupe_key: r.dedupeKey,
  status: r.status,
  summary: r.summary,
  dry_run: r.dryRun ? 1 : 0,
  runner: r.runner,
  session_id: r.sessionId,
  thread_url: r.threadUrl,
  worktree_path: r.worktreePath,
  cost_usd: r.costUsd,
  detail: r.detail,
  exit_code: r.exitCode,
  error: r.error,
  deferred: r.deferred,
  needs_attention: r.needsAttention ? 1 : 0,
  dismissed_at: r.dismissedAt,
  output_json: r.output ? JSON.stringify(r.output) : null,
  model_json: r.model ? JSON.stringify(r.model) : null,
  created_at: r.createdAt,
  started_at: r.startedAt,
  finished_at: r.finishedAt,
  updated_at: r.updatedAt,
  machine_id: r.machine?.id ?? null,
  machine_name: r.machine?.name ?? null,
  checkout_path: r.checkoutPath ?? null,
  sent_to_id: r.sentTo?.id ?? null,
  sent_to_name: r.sentTo?.name ?? null,
});

/** What a hand delete weighs about a run before it goes (see the service's `deleteRuns`). */
export interface RunDeleteFacts {
  id: string;
  automation: string;
  taskId: string | null;
  status: SailRunStatus;
  createdAt: string;
  runner: string | null;
  worktreePath: string | null;
  /** The machine the run's work was done on (its own run there, sent there, or counted there), else null. */
  machineId: string | null;
  /**
   * Its task is still held by a machine, or was taken from one that hasn't been told yet: either way the machine hasn't
   * been told to clean up after it.
   */
  heldTask: boolean;
  /** On a task that isn't done or archived. */
  openTask: boolean;
  /** The newest succeeded answer of a scheduled agent in its project: what its next run is handed. */
  latestAnswer: boolean;
}

/** Escapes `%`, `_` and the escape character itself for `LIKE ? ESCAPE '\'`. */
const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

const encodeCursor = (run: Pick<RunRow, "created_at" | "id">): string =>
  Buffer.from(JSON.stringify([run.created_at, run.id])).toString("base64url");

/** The (created_at, id) a cursor stands for; null when it isn't one this repo made. */
function decodeCursor(cursor: string): [string, string] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string")) {
      return [value[0] as string, value[1] as string];
    }
  } catch {
    // Not base64url or not JSON: the same as any other cursor we didn't make.
  }
  return null;
}

/** What each outcome of the history filter matches (SailRunOutcome). */
const OUTCOME_CLAUSE: Record<NonNullable<SailRunFilter["outcome"]>, string> = {
  failed: "(r.dry_run = 0 AND r.status = 'failed')",
  succeeded: "(r.dry_run = 0 AND r.status = 'succeeded')",
  deferred: "(r.dry_run = 0 AND r.status = 'skipped' AND r.deferred IS NOT NULL)",
  skipped: "(r.dry_run = 0 AND r.status = 'skipped' AND r.deferred IS NULL)",
  preview: "r.dry_run = 1",
  active: "r.status IN ('queued', 'running')",
};

/** The WHERE clause and bindings for a history filter (runs are aliased `r`). */
function filterClause(filter: SailRunFilter): { where: string; params: SQLInputValue[] } {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (filter.automation !== SAIL_ALL_RUNS) {
    where.push("r.automation = ?");
    params.push(filter.automation);
  }
  if (filter.projectId) {
    where.push("r.project_id = ?");
    params.push(filter.projectId);
  }
  if (filter.taskId) {
    where.push("r.task_id = ?");
    params.push(filter.taskId);
  }
  // Stored times are always toISOString(), so a filter time is normalized the same way and compares as text.
  if (filter.since) {
    where.push("r.created_at >= ?");
    params.push(new Date(filter.since).toISOString());
  }
  if (filter.until) {
    where.push("r.created_at < ?");
    params.push(new Date(filter.until).toISOString());
  }
  if (filter.outcome) where.push(OUTCOME_CLAUSE[filter.outcome]);
  if (filter.q) {
    const like = likePattern(filter.q);
    // "#42" or "#E7": the runs of that task.
    const taskNumber = filter.q.startsWith("#") ? (parseTaskNumberRef(filter.q)[0] ?? null) : null;
    where.push(
      `(r.id LIKE ? ESCAPE '\\' OR r.summary LIKE ? ESCAPE '\\'
        OR json_extract(r.output_json, '$.summary') LIKE ? ESCAPE '\\'
        OR json_extract(r.output_json, '$.handover') LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.title LIKE ? ESCAPE '\\')
        ${taskNumber ? "OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id AND t.number_prefix = ? AND t.number = ?)" : ""})`,
    );
    params.push(like, like, like, like, like);
    if (taskNumber) params.push(taskNumber.prefix, taskNumber.number);
  }
  return { where: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", params };
}

/**
 * That no later run has succeeded at what the flagged run `r` was about, so its flag still stands: no later success of
 * the same automation on the task. Review PRs makes several runs on a task that don't answer each other, which only
 * their keys tell apart, so its runs all pass here (the one binding is its key) and `unanswered` checks them.
 * The + keeps SQLite to the task's few runs: by `sail_runs_finished` it would read all the automation's since.
 */
const NOT_ANSWERED = `(r.automation = ? OR NOT EXISTS (
  SELECT 1 FROM sail_runs s
  WHERE s.task_id = r.task_id AND s.automation = r.automation AND s.status = 'succeeded' AND s.dry_run = 0
    AND +s.finished_at > r.updated_at
))`;

/** That a run was made at one of the places bound with `placeList`. No id is empty, so '' stands for this server. */
const MADE_AT = "COALESCE(machine_id, sent_to_id, ran_on_id, '') IN (SELECT value FROM json_each(?))";
const placeList = (places: readonly (string | null)[]): string => jsonList(places.map((id) => id ?? ""));

/** Typed access to sail_runs, the engine's history. */
export function createSailRunsRepo(sql: Sql) {
  /** Of flagged runs that passed `NOT_ANSWERED`, those no later Review PRs success answers (`reviewRunAnswers`). */
  const unanswered = <T extends Pick<RunRow, "automation" | "dedupe_key" | "updated_at"> & { task_id: string | null }>(
    rows: T[],
  ): T[] => {
    const reviewed = new Set(rows.flatMap((r) => (r.automation === SAIL_REVIEW_PRS && r.task_id ? [r.task_id] : [])));
    // Asked for every board summary: most boards have no flagged review, and then nothing more is read.
    if (reviewed.size === 0) return rows;
    const successes = new Map<string, { dedupe_key: string; finished_at: string }[]>();
    // The + is as in NOT_ANSWERED.
    for (const s of sql.all<{ task_id: string; dedupe_key: string; finished_at: string }>(
      `SELECT task_id, dedupe_key, finished_at FROM sail_runs
       WHERE task_id IN (SELECT value FROM json_each(?)) AND automation = ? AND status = 'succeeded' AND dry_run = 0
         AND +finished_at IS NOT NULL`,
      jsonList([...reviewed]),
      SAIL_REVIEW_PRS,
    )) {
      const ofTask = successes.get(s.task_id);
      if (ofTask) ofTask.push(s);
      else successes.set(s.task_id, [s]);
    }
    return rows.filter(
      (r) =>
        r.automation !== SAIL_REVIEW_PRS ||
        !(successes.get(r.task_id ?? "") ?? []).some(
          (s) => s.finished_at > r.updated_at && reviewRunAnswers(s.dedupe_key, r.dedupe_key),
        ),
    );
  };

  return {
    /**
     * One page of the history page's list: runs matching the filter, newest first, `limit` of them after the cursor.
     * Paged by (created_at, id), so runs made meanwhile don't shift a page. Null cursor means the first page; a cursor
     * this repo didn't make is `invalid`.
     */
    history(
      filter: SailRunFilter,
      cursor: string | undefined,
      limit: number,
    ): { runs: SailRun[]; nextCursor: string | null } | "invalid" {
      const { where, params } = filterClause(filter);
      let after = "";
      if (cursor !== undefined) {
        const at = decodeCursor(cursor);
        if (!at) return "invalid";
        after = `${where ? " AND" : "WHERE"} (r.created_at < ? OR (r.created_at = ? AND r.id < ?))`;
        params.push(at[0], at[0], at[1]);
      }
      const rows = sql.all<RunRow>(
        `SELECT r.* FROM sail_runs r ${where}${after} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
        ...params,
        limit + 1,
      );
      const page = rows.slice(0, limit);
      return { runs: page.map(toRun), nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!) : null };
    },
    /** The ids of every run matching the filter. */
    idsMatching(filter: SailRunFilter): string[] {
      const { where, params } = filterClause(filter);
      return sql.all<{ id: string }>(`SELECT r.id FROM sail_runs r ${where}`, ...params).map((r) => r.id);
    },
    /** What a hand delete weighs about each of these runs; an id that doesn't exist isn't returned. */
    deleteFacts(ids: readonly string[]): RunDeleteFacts[] {
      return sql
        .all<{
          id: string;
          automation: string;
          task_id: string | null;
          status: SailRunStatus;
          created_at: string;
          runner: string | null;
          worktree_path: string | null;
          machine: string | null;
          held_task: number;
          open_task: number;
          latest_answer: number;
        }>(
          `SELECT r.id, r.automation, r.task_id, r.status, r.created_at, r.runner, r.worktree_path,
             COALESCE(r.machine_id, r.sent_to_id, r.ran_on_id) AS machine,
             r.task_id IS NOT NULL AND (
               EXISTS (SELECT 1 FROM task_holds h WHERE h.task_id = r.task_id)
               OR EXISTS (SELECT 1 FROM lost_holds l WHERE l.task_id = r.task_id)
             ) AS held_task,
             r.task_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM tasks t WHERE t.id = r.task_id AND t.status <> 'done' AND t.archived_at IS NULL
                 AND t.deleted_at IS NULL
             ) AS open_task,
             r.id IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY automation, project_id ORDER BY finished_at DESC, rowid DESC) AS n
                 FROM sail_runs
                 WHERE project_id IS NOT NULL AND task_id IS NULL AND dry_run = 0 AND status = 'succeeded'
                   AND json_extract(output_json, '$.kind') = 'scheduled_agent'
               ) WHERE n = 1
             ) AS latest_answer
           FROM sail_runs r WHERE r.id IN (SELECT value FROM json_each(?))`,
          jsonList(ids),
        )
        .map((r) => ({
          id: r.id,
          automation: r.automation,
          taskId: r.task_id,
          status: r.status,
          createdAt: r.created_at,
          runner: r.runner,
          worktreePath: r.worktree_path,
          machineId: r.machine,
          heldTask: r.held_task === 1,
          openTask: r.open_task === 1,
          latestAnswer: r.latest_answer === 1,
        }));
    },
    /** Deletes these runs; the caller has already weighed which may go. Returns how many were removed. */
    deleteIds(ids: readonly string[]): number {
      return Number(
        sql.run("DELETE FROM sail_runs WHERE id IN (SELECT value FROM json_each(?))", jsonList(ids)).changes,
      );
    },
    get(id: string): SailRun | null {
      const row = sql.get<RunRow>("SELECT * FROM sail_runs WHERE id = ?", id);
      return row ? toRun(row) : null;
    },
    insert(run: SailRun): void {
      sql.insert("sail_runs", toRow(run));
    },
    update(run: SailRun): void {
      sql.update("sail_runs", toRow(run));
    },
    /** Records whether the run's automation started an agent as the run was recorded (migration 105). */
    setStartsAgent(id: string, startsAgent: boolean): void {
      sql.run("UPDATE sail_runs SET starts_agent = ? WHERE id = ?", startsAgent ? 1 : 0, id);
    },
    /**
     * On a cloud server: the machine a run's agent went to (`086_sail_run_ran_on.sql`), whose runs today it is one of.
     * Not part of SailRun, so a save of the run leaves it as it is.
     */
    setRanOn(id: string, machineId: string): void {
      sql.run("UPDATE sail_runs SET ran_on_id = ? WHERE id = ?", machineId, id);
    },
    /** A machine's runs adopted for a task it has no row of, by the end of their key (`ADOPTED_TASK_MARK` and the id). */
    adoptedForTask(keyEnd: string): SailRun[] {
      return sql
        .all<RunRow>(
          "SELECT * FROM sail_runs WHERE dedupe_key LIKE 'machine:%' AND substr(dedupe_key, -length(?)) = ?",
          keyEnd,
          keyEnd,
        )
        .map(toRun);
    },
    /** On a machine: the task's count an adopted run was sent with (migration 104). Not part of SailRun either. */
    setFence(id: string, fence: number): void {
      sql.run("UPDATE sail_runs SET fence = ? WHERE id = ?", fence, id);
    },
    fenceOf(id: string): number | null {
      return sql.get<{ fence: number | null }>("SELECT fence FROM sail_runs WHERE id = ?", id)?.fence ?? null;
    },
    /** The machine `setRanOn` recorded, or null. */
    ranOn(id: string): string | null {
      return (
        sql.get<{ ran_on_id: string | null }>("SELECT ran_on_id FROM sail_runs WHERE id = ?", id)?.ran_on_id ?? null
      );
    },
    /** Marks a run as given up on because `machineId` couldn't be reached (migration 060). */
    markUnreachable(id: string, machineId: string): void {
      sql.run("UPDATE sail_runs SET unreachable_machine_id = ? WHERE id = ?", machineId, id);
    },
    /** Takes the mark off: the run has been corrected, or is past correcting. */
    clearUnreachable(id: string): void {
      sql.run("UPDATE sail_runs SET unreachable_machine_id = NULL WHERE id = ?", id);
    },
    /** None of the runs given up on because `machineId` couldn't be reached can be read there any more. */
    forgetUnreachable(machineId: string): void {
      sql.run("UPDATE sail_runs SET unreachable_machine_id = NULL WHERE unreachable_machine_id = ?", machineId);
    },
    /** The failed runs given up on because `machineId` couldn't be reached, oldest first. */
    unreachableOn(machineId: string): SailRun[] {
      return sql
        .all<RunRow>(
          `SELECT * FROM sail_runs WHERE unreachable_machine_id = ? AND status = 'failed' ORDER BY created_at, id`,
          machineId,
        )
        .map(toRun);
    },
    /** The run holding an automation's dedupe key, real or dry. */
    byKey(automation: string, dedupeKey: string, dryRun: boolean): SailRun | null {
      const row = sql.get<RunRow>(
        "SELECT * FROM sail_runs WHERE automation = ? AND dedupe_key = ? AND dry_run = ?",
        automation,
        dedupeKey,
        dryRun ? 1 : 0,
      );
      return row ? toRun(row) : null;
    },
    /** Whether the automation already has a run (real or dry-run, as asked) for this dedupe key. */
    exists(automation: string, dedupeKey: string, dryRun: boolean): boolean {
      return (
        sql.get(
          "SELECT 1 FROM sail_runs WHERE automation = ? AND dedupe_key = ? AND dry_run = ?",
          automation,
          dedupeKey,
          dryRun ? 1 : 0,
        ) !== undefined
      );
    },
    /**
     * The newest real run of a scheduled agent in a project that succeeded and left an answer: the one whose handover
     * the next run gets. A failed or skipped run leaves no answer to pick, so the one before it still counts.
     */
    lastScheduledAnswer(automation: string, projectId: string, sentTo: string | null = null): SailRun | null {
      const row = sql.get<RunRow>(
        `SELECT * FROM sail_runs WHERE automation = ? AND project_id = ? AND task_id IS NULL AND dry_run = 0
         AND status = 'succeeded' AND json_extract(output_json, '$.kind') = 'scheduled_agent'
         AND (? IS NULL OR sent_to_id = ?)
         ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
        automation,
        projectId,
        sentTo,
        sentTo,
      );
      return row ? toRun(row) : null;
    },
    /**
     * The machines real runs of these automations in the project worked on since `since` (each once, by id): sent
     * there, replayed from there, or gone there with their task.
     */
    machinesSince(projectId: string, automations: readonly string[], since: string): string[] {
      return sql
        .all<{ machine: string }>(
          `SELECT DISTINCT COALESCE(machine_id, sent_to_id, ran_on_id) AS machine FROM sail_runs
           WHERE dry_run = 0 AND created_at >= ? AND automation IN (SELECT value FROM json_each(?))
           AND (project_id = ? OR task_id IN (SELECT id FROM tasks WHERE project_id = ?))
           AND COALESCE(machine_id, sent_to_id, ran_on_id) IS NOT NULL ORDER BY machine`,
          since,
          jsonList(automations),
          projectId,
          projectId,
        )
        .map((r) => r.machine);
    },
    /**
     * The newest run that made this headless session, if any: of this harness, as another's may have the same id. An older
     * run that doesn't say what it ran on (`model` null) may be of any.
     */
    forSession(sessionId: string, harness: AgentHarness): SailRun | null {
      const runs = sql
        .all<RunRow>("SELECT * FROM sail_runs WHERE session_id = ? ORDER BY created_at DESC, rowid DESC", sessionId)
        .map(toRun);
      return runs.find((run) => !run.model || run.model.provider === harness) ?? null;
    },
    /** Newest first. */
    // Newest first; rowid breaks a tie in created_at (runs made in one millisecond), which a random id can't.
    forTask(taskId: string, limit: number): SailRun[] {
      return sql
        .all<RunRow>(
          "SELECT * FROM sail_runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
          taskId,
          limit,
        )
        .map(toRun);
    },
    /**
     * Every real run of a task that may have an agent at work, of any automation, newest first: queued or running, or
     * one that launched or messaged a thread or session. No limit, so no later run hides an earlier one; a task has few.
     */
    agentRunsForTask(taskId: string): AgentRun[] {
      return sql
        .all<RunRow & { starts_agent: number | null }>(
          `SELECT * FROM sail_runs WHERE task_id = ? AND dry_run = 0
             AND (status IN ('queued', 'running') OR thread_url IS NOT NULL OR session_id IS NOT NULL)
           ORDER BY created_at DESC, rowid DESC`,
          taskId,
        )
        .map((r) => ({ ...toRun(r), startsAgent: r.starts_agent === null ? null : r.starts_agent === 1 }));
    },
    /** Newest first. */
    forProject(projectId: string, limit: number): SailRun[] {
      return sql
        .all<RunRow>(
          "SELECT * FROM sail_runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
          projectId,
          limit,
        )
        .map(toRun);
    },
    /** One automation's runs in a project, newest first. */
    forProjectAutomation(projectId: string, automation: string, limit: number): SailRun[] {
      return sql
        .all<RunRow>(
          "SELECT * FROM sail_runs WHERE project_id = ? AND automation = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
          projectId,
          automation,
          limit,
        )
        .map(toRun);
    },
    /** One automation's runs made at or after `since`, real and dry, newest first: its week. */
    automationSince(automation: string, since: string): WeekRun[] {
      return sql
        .all<Pick<RunRow, "id" | "dedupe_key" | "status" | "dry_run" | "deferred" | "cost_usd" | "created_at">>(
          `SELECT id, dedupe_key, status, dry_run, deferred, cost_usd, created_at FROM sail_runs
           WHERE automation = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC`,
          automation,
          since,
        )
        .map((r) => ({
          id: r.id,
          dedupeKey: r.dedupe_key,
          status: r.status,
          dryRun: r.dry_run === 1,
          deferred: r.deferred as SailRun["deferred"],
          costUsd: r.cost_usd,
          createdAt: r.created_at,
        }));
    },
    /** One automation's newest real finished runs, newest first, as many as `limit`. */
    latestFinishedOf(automation: string, limit: number): SailRun[] {
      return sql
        .all<RunRow>(
          `SELECT * FROM sail_runs WHERE automation = ? AND dry_run = 0 AND finished_at IS NOT NULL
           ORDER BY finished_at DESC, rowid DESC LIMIT ?`,
          automation,
          limit,
        )
        .map(toRun);
    },
    /**
     * One automation's real failed runs in a project since its newest success there, finished after `after` (all, when
     * null), newest first: every one, however many skipped runs came between.
     */
    failedSinceSuccess(automation: string, projectId: string, after: string | null): SailRun[] {
      const scope = "automation = ? AND project_id = ? AND dry_run = 0 AND finished_at > ?";
      const args = [automation, projectId, after ?? ""] as const;
      // Read on its own, once: as a subquery SQLite looks for it again for every failed run in the history.
      const success = sql.get<{ finished_at: string; row: number }>(
        `SELECT finished_at, rowid AS row FROM sail_runs WHERE ${scope} AND status = 'succeeded'
         ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
        ...args,
      );
      return sql
        .all<RunRow>(
          `SELECT * FROM sail_runs WHERE ${scope} AND status = 'failed' AND (finished_at, rowid) > (?, ?)
           ORDER BY finished_at DESC, rowid DESC`,
          ...args,
          success?.finished_at ?? "",
          success?.row ?? 0,
        )
        .map(toRun);
    },
    /** This server's own real runs deferred for `deferral` whose work hasn't been taken up again (key not retired). */
    deferredBy(deferral: SailRunDeferral): SailRun[] {
      return sql
        .all<RunRow>(
          `SELECT * FROM sail_runs
           WHERE status = 'skipped' AND dry_run = 0 AND deferred = ? AND dedupe_key NOT LIKE ? AND machine_id IS NULL
           ORDER BY finished_at, id`,
          deferral,
          `${RETRIED_PREFIX}%`,
        )
        .map(toRun);
    },
    /** Oldest first. */
    withStatus(statuses: readonly SailRunStatus[]): SailRun[] {
      return sql
        .all<RunRow>(
          "SELECT * FROM sail_runs WHERE status IN (SELECT value FROM json_each(?)) ORDER BY created_at, id",
          jsonList(statuses),
        )
        .map(toRun);
    },
    /** How many there are, without reading them. */
    countWithStatus(statuses: readonly SailRunStatus[]): number {
      return sql.all<{ n: number }>(
        "SELECT count(*) AS n FROM sail_runs WHERE status IN (SELECT value FROM json_each(?))",
        jsonList(statuses),
      )[0]!.n;
    },
    /** Finished headless runs that made a worktree, oldest first: what worktree cleanup looks at. */
    finishedWithWorktree(): SailRun[] {
      return sql
        .all<RunRow>(
          // A run replayed from a machine has its worktree there: that machine cleans it up.
          `SELECT * FROM sail_runs WHERE runner = 'headless' AND worktree_path IS NOT NULL
           AND finished_at IS NOT NULL AND machine_id IS NULL AND sent_to_id IS NULL ORDER BY finished_at, id`,
        )
        .map(toRun);
    },
    /** Real runs that finished at or after `from` and before `to`, oldest first, leaving out these automations. */
    between(from: string, to: string, except: readonly string[], machineId: string | null = null): SailRun[] {
      return sql
        .all<RunRow>(
          // No index has these, and the + keeps SQLite from looking up each run there is through one that doesn't help.
          `SELECT * FROM sail_runs WHERE +dry_run = 0 AND finished_at >= ? AND finished_at < ?
           AND automation NOT IN (SELECT value FROM json_each(?))
           AND (? IS NULL OR COALESCE(machine_id, sent_to_id, ran_on_id) = ?) ORDER BY finished_at, id`,
          from,
          to,
          jsonList(except),
          machineId,
          machineId,
        )
        .map(toRun);
    },
    /**
     * Real runs of these automations that started at or after `since`, leaving out the ones that start no agent: Fix
     * PRs give-ups, thread resolving and no-action records, failed check scripts and Start planned's hand-overs to a
     * machine, retried or not. Only the runs made at one of
     * `places`: null for this server's own, a machine's id for the runs replayed from it, sent to it or, on a
     * cloud server, that ran there (`ran_on_id`).
     */
    /** `agentKeyPrefix`: a key prefix whose runs count whatever their automation (a runner's adopted runs). */
    startedSince(
      automations: readonly string[],
      since: string,
      places: readonly (string | null)[] = [null],
      agentKeyPrefix: string | null = null,
    ): number {
      // A retried run's key is `retried:<id>:<key>`, and an id has no colon.
      const noAgent = [
        FIX_GAVE_UP_KEY_PREFIX,
        FIX_RESOLVE_KEY_PREFIX,
        FIX_VERDICT_KEY_PREFIX,
        CHECK_FAILED_KEY_PREFIX,
        HANDOVER_KEY_PREFIX,
      ].flatMap((prefix) => [`${prefix}%`, `${RETRIED_PREFIX}%:${prefix}%`]);
      return (
        sql.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sail_runs WHERE dry_run = 0 AND started_at >= ?
           AND ${MADE_AT}
           AND (automation IN (SELECT value FROM json_each(?)) OR dedupe_key LIKE ?)
           ${noAgent.map(() => "AND dedupe_key NOT LIKE ?").join(" ")}`,
          since,
          placeList(places),
          jsonList(automations),
          agentKeyPrefix === null ? null : `${agentKeyPrefix}%`,
          ...noAgent,
        )?.n ?? 0
      );
    },
    /**
     * What real runs created at or after `since` cost, in USD. Like `startedSince`, only the runs made at
     * one of `places`: null for this server's own, a machine's id for the runs replayed from it or sent to it.
     */
    spendSince(since: string, places: readonly (string | null)[] = [null]): number {
      return (
        sql.get<{ total: number | null }>(
          `SELECT SUM(cost_usd) AS total FROM sail_runs WHERE dry_run = 0 AND created_at >= ? AND ${MADE_AT}`,
          since,
          placeList(places),
        )?.total ?? 0
      );
    },
    /** Each automation's latest real finished run: its status and when it finished. */
    latestFinished(): { automation: string; status: SailRunStatus; at: string }[] {
      // One step in the index to each automation there is, and one to its latest run: a GROUP BY or a window function
      // reads every finished run for the same answer.
      return sql.all<{ automation: string; status: SailRunStatus; at: string }>(
        `WITH RECURSIVE ran(automation) AS (
           SELECT MIN(automation) FROM sail_runs WHERE dry_run = 0 AND finished_at IS NOT NULL
           UNION ALL
           SELECT (SELECT MIN(s.automation) FROM sail_runs s
                   WHERE s.dry_run = 0 AND s.finished_at IS NOT NULL AND s.automation > ran.automation)
           FROM ran WHERE ran.automation IS NOT NULL
         )
         SELECT r.automation, r.status, r.finished_at AS at
         FROM ran JOIN sail_runs r ON r.rowid = (
           SELECT l.rowid FROM sail_runs l
           WHERE l.automation = ran.automation AND l.dry_run = 0 AND l.finished_at IS NOT NULL
           ORDER BY l.finished_at DESC, l.rowid DESC LIMIT 1
         )
         ORDER BY r.automation`,
      );
    },
    /** Dry runs ("would …") per automation made since `since`, for the Preview hint. */
    dryRunCountsSince(since: string): { automation: string; count: number }[] {
      return sql.all<{ automation: string; count: number }>(
        // The + keeps SQLite from reading every run there is through an index that has them by automation already.
        `SELECT automation, COUNT(*) AS count FROM sail_runs
         WHERE dry_run = 1 AND created_at >= ? GROUP BY +automation ORDER BY automation`,
        since,
      );
    },
    /**
     * Real failed runs whose needs-attention flag still stands on their task, by the rules `attentionFor` uses for each
     * run (not dismissed, written since the task last changed status, not answered by a later success), newest first.
     * Unstick never fails, so its activity exception doesn't arise.
     */
    standingFailures(limit: number): SailRun[] {
      // The limit comes after `unanswered`, which may drop some.
      const rows = sql.all<RunRow>(
        `SELECT r.* FROM sail_runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.dry_run = 0 AND r.status = 'failed' AND r.needs_attention = 1 AND r.dismissed_at IS NULL
           AND r.updated_at >= t.status_changed_at AND ${NOT_ANSWERED}
         ORDER BY r.updated_at DESC, r.rowid DESC`,
        SAIL_REVIEW_PRS,
      );
      return unanswered(rows).slice(0, limit).map(toRun);
    },
    /** When the task's latest run flagged needs_attention (and not dismissed) was last written, if it has one. */
    latestFlaggedAt(taskId: string): string | null {
      return (
        sql.get<{ at: string | null }>(
          "SELECT MAX(updated_at) AS at FROM sail_runs WHERE task_id = ? AND needs_attention = 1 AND dismissed_at IS NULL",
          taskId,
        )?.at ?? null
      );
    },
    /**
     * Marks every flagged run of the task as dismissed, so none of them stands any more: an older flagged run must
     * not resurface once the latest is dismissed. The runs themselves stay as they were.
     */
    dismissFlagged(taskId: string, at: string): void {
      sql.run(
        "UPDATE sail_runs SET dismissed_at = ? WHERE task_id = ? AND needs_attention = 1 AND dismissed_at IS NULL",
        at,
        taskId,
      );
    },
    /**
     * Per task, when its newest clean Sail PR review started: a real, succeeded Review PRs run whose verdict
     * handed off as "clean" and raised nothing blocking or major. The local review counts it as the re-review of
     * fixes made at the round limit. The start, not the finish, is what says the review saw the fixes: one that
     * began before they were resolved may have read the old head. The hand-off alone isn't enough, because a
     * high fix threshold lets a review with major issues hand off clean, and the local gate is blocking and major.
     */
    cleanPrReviewTimes(taskIds: readonly string[]): Map<string, string> {
      const rows = sql.all<{ task_id: string; at: string }>(
        `SELECT task_id, MAX(COALESCE(started_at, finished_at)) AS at FROM sail_runs
         WHERE task_id IN (SELECT value FROM json_each(?)) AND automation = ? AND status = 'succeeded' AND dry_run = 0
           AND COALESCE(started_at, finished_at) IS NOT NULL AND json_extract(output_json, '$.kind') = 'pr_review'
           AND json_extract(output_json, '$.handoff') = 'clean'
           AND COALESCE(json_extract(output_json, '$.counts.blocking'), 0)
             + COALESCE(json_extract(output_json, '$.counts.major'), 0) = 0
         GROUP BY task_id`,
        jsonList(taskIds),
        SAIL_REVIEW_PRS,
      );
      return new Map(rows.map((r) => [r.task_id, r.at]));
    },
    /**
     * Per task, the message of its latest run flagged needs_attention, while it stands: the user hasn't dismissed it,
     * no real run of the same automation on the task has succeeded since (for a Review PRs run, one that answers it:
     * `reviewRunAnswers`), and the task hasn't changed status since.
     * A flagged Unstick run also clears when anyone but Sail has logged activity on the task since.
     * With `machineId`, only the runs that worked on that machine count (a Dream run reads only its own machine's).
     */
    attentionFor(taskIds: readonly string[], machineId: string | null = null): Map<string, string> {
      const rows = sql.all<
        Pick<RunRow, "automation" | "dedupe_key" | "updated_at"> & { task_id: string; message: string }
      >(
        `SELECT r.task_id, r.automation, r.dedupe_key, r.updated_at, COALESCE(r.error, r.summary) AS message
         FROM sail_runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.task_id IN (SELECT value FROM json_each(?)) AND r.needs_attention = 1
           AND r.dismissed_at IS NULL AND r.updated_at >= t.status_changed_at
           AND (? IS NULL OR COALESCE(r.machine_id, r.sent_to_id, r.ran_on_id) = ?)
           AND NOT (r.automation = ? AND EXISTS (
             SELECT 1 FROM logbook_entries e WHERE e.task_id = r.task_id AND e.actor <> ? AND e.at > r.updated_at
           ))
           AND ${NOT_ANSWERED}
         ORDER BY r.updated_at, r.id`,
        jsonList(taskIds),
        machineId,
        machineId,
        SAIL_UNSTICK,
        SAIL_ACTOR,
        SAIL_REVIEW_PRS,
      );
      // Ordered oldest first, so the latest flagged run's message wins.
      return new Map(unanswered(rows).map((r) => [r.task_id, r.message]));
    },
    /** Which of these runs worked on the machine: made there, sent there or counted there. */
    onMachine(ids: readonly string[], machineId: string): Set<string> {
      if (ids.length === 0) return new Set();
      const rows = sql.all<{ id: string }>(
        `SELECT id FROM sail_runs WHERE id IN (SELECT value FROM json_each(?))
         AND COALESCE(machine_id, sent_to_id, ran_on_id) = ?`,
        jsonList(ids),
        machineId,
      );
      return new Set(rows.map((r) => r.id));
    },
  };
}
