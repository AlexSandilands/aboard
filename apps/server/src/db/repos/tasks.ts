import { z } from "zod";
import {
  MovedFrom,
  MovedTo,
  SignOff,
  TaskApproval,
  TaskOrigin,
  TaskPrReviewers,
  WorkingBranch,
  overrideValue,
  parseModelChoice,
  parseTaskNumberRef,
  readTaskOperationModels,
  type ModelChoice,
  type TaskOperationModels,
} from "@repo/contracts";
import type {
  AttentionRequest,
  EpicDelivery,
  ModelTier,
  SuggestedModel,
  TaskKind,
  TaskResolution,
  TaskStatus,
} from "@repo/contracts";
import { parseJson } from "../database.ts";
import { jsonList, type Sql } from "./sql.ts";

/** A JSON column, or null when it is empty or none of the shape (a hand-edited database). */
const stored = <T extends z.ZodType>(schema: T, json: string | null): z.infer<T> | null =>
  // Most are empty, and zod's error for each cost a third of the time it takes to read a board.
  json === null ? null : (schema.safeParse(parseJson(json)).data ?? null);

/** A tasks row in domain shape. */
export interface TaskRecord {
  id: string;
  number: number;
  /** '' for a task the board numbered; the prefix of the machine that numbered it otherwise (`#E7`). */
  numberPrefix: string;
  projectId: string;
  kind: TaskKind;
  /** The epic this task belongs to. */
  parentId: string | null;
  title: string;
  description: string | null;
  planContext: string | null;
  status: TaskStatus;
  position: string;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  statusChangedAt: string;
  resolution: TaskResolution | null;
  resolvedByTaskId: string | null;
  /** null inherits the global auto-review setting. */
  autoReview: boolean | null;
  /** Reviewer model override: null inherits the project's, then the board's. */
  reviewModel: ModelChoice | null;
  /** Review PRs' reviewers for this task's PRs; null follows the automation. */
  prReviewers: TaskPrReviewers | null;
  /** The task's own model per operation Sail runs on it; empty follows the automation, then the board. */
  operationModels: TaskOperationModels;
  /** Sail flag: null is Default, which never auto-starts the task. */
  sail: boolean | null;
  /** Auto-merge flag: null is Default, which, like false, never lets merge_task_pr merge the task's PR. */
  autoMerge: boolean | null;
  /** Its agent shows a mockup and waits for the user's pick first. Never on with `autoMerge`. */
  mockupFirst: boolean;
  /** What the user signed off of what PR reviewers asked a person to settle; empty for nothing. */
  signOffs: SignOff[];
  /** Shows in the priority lane above every project. */
  priority: boolean;
  /** A task for people to track, which agents and Sail leave alone. */
  manual: boolean;
  /** `YYYY-MM-DD`, no time or timezone; null for none. */
  dueDate: string | null;
  /** An agent's standing request for the user's attention; null when none. */
  attentionRequest: AttentionRequest | null;
  suggestedModel: SuggestedModel | null;
  /** An epic's delivery; null until someone chooses one (which delivers to main). */
  delivery: EpicDelivery | null;
  /** An epic's integration branch while it uses integration delivery. */
  integrationBranch: string | null;
  /** That branch was there already: the board didn't make it, so it never makes it again. */
  integrationBranchAdopted: boolean;
  /** The task's own target branch; null follows its epic, then its project (contracts taskTarget). */
  targetBranch: string | null;
  /** When an integration epic was marked merged into the default branch by hand; null when not. */
  integrationMergedAt: string | null;
  /** Where the task was moved to on another machine, while this copy stays archived; null otherwise. */
  movedTo: MovedTo | null;
  /** Its number on the board it came from, when it had to take another here (ADR 0040). */
  movedFrom: MovedFrom | null;
  /** When it went to the trash; null for a live task. Trashed tasks are hidden from every query but the trash's. */
  deletedAt: string | null;
  /** Where it runs: a connected machine's id or `here`; null follows its project (contracts runOn.ts). */
  runOn: string | null;
  /** The last machine that held it, kept once it is back (fleet.md#where-a-task-ran); null if none did. */
  ranOn: RanOnRecord | null;
  /** The branch its work goes on since it was reassigned to another machine; null for one that never was. */
  workingBranch: WorkingBranch | null;
  /** Which credential made it; null for a task from before origins were recorded. */
  origin: TaskOrigin | null;
  /**
   * The owner's yes that it may be started; null for none. Written with `setApproval` only. Tasks from before the gate
   * have the migration's mark.
   */
  approval: StoredApproval | null;
}

/** An approval with what was approved, to tell a later change from it (services/approvals.ts). */
export const StoredApproval = TaskApproval.extend({
  /** The fingerprint of the approved text; null when it isn't known yet, for a task from before the gate. */
  content: z.string().nullable(),
  /** The project and machine it was approved for; null as for `content`, and on a machine, which decides neither. */
  place: z.string().nullable(),
  /** The task changed after it started, so what it says now isn't what was approved. */
  drifted: z.boolean().default(false),
  /**
   * An agent started on what was approved, on a machine: what the task came to say after that is the work's own. False
   * again once the task is back in Backlog or Planned.
   */
  begun: z.boolean().default(false),
});
export type StoredApproval = z.infer<typeof StoredApproval>;

/** A machine a task ran on. `machineId` is null once the machine is unknown here (a restore on another board). */
export interface RanOnRecord {
  machineId: string | null;
  name: string;
  prefix: string;
}

interface TaskRow {
  id: string;
  number: number;
  number_prefix: string;
  project_id: string;
  kind: TaskKind;
  parent_id: string | null;
  title: string;
  description: string | null;
  plan_context: string | null;
  status: TaskStatus;
  position: string;
  archived_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  status_changed_at: string;
  resolution: TaskResolution | null;
  resolved_by_task_id: string | null;
  auto_review: number | null;
  review_model_json: string | null;
  pr_reviewers_json: string | null;
  operation_models_json: string | null;
  sail: number | null;
  auto_merge: number | null;
  mockup_first: number;
  sign_offs_json: string | null;
  priority: number;
  manual: number;
  due_date: string | null;
  attention_message: string | null;
  attention_actor: string | null;
  attention_requested_at: string | null;
  suggested_tier: ModelTier | null;
  suggested_reason: string | null;
  delivery: EpicDelivery | null;
  integration_branch: string | null;
  integration_branch_adopted: number;
  target_branch: string | null;
  integration_merged_at: string | null;
  moved_to_json: string | null;
  moved_from_json?: string | null;
  deleted_at: string | null;
  run_on: string | null;
  ran_on_machine_id: string | null;
  ran_on_machine_name: string | null;
  ran_on_machine_prefix: string | null;
  working_branch_json: string | null;
  origin_json: string | null;
  approval_json: string | null;
}

const toRecord = (r: TaskRow): TaskRecord => ({
  id: r.id,
  number: r.number,
  numberPrefix: r.number_prefix,
  projectId: r.project_id,
  kind: r.kind,
  parentId: r.parent_id,
  title: r.title,
  description: r.description,
  planContext: r.plan_context,
  status: r.status,
  position: r.position,
  archivedAt: r.archived_at,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  statusChangedAt: r.status_changed_at,
  resolution: r.resolution,
  resolvedByTaskId: r.resolved_by_task_id,
  autoReview: r.auto_review === null ? null : r.auto_review !== 0,
  reviewModel: r.review_model_json ? overrideValue(parseModelChoice(parseJson(r.review_model_json))) : null,
  prReviewers: stored(TaskPrReviewers, r.pr_reviewers_json),
  operationModels: readTaskOperationModels(parseJson(r.operation_models_json)),
  sail: r.sail === null ? null : r.sail !== 0,
  autoMerge: r.auto_merge === null ? null : r.auto_merge !== 0,
  mockupFirst: r.mockup_first !== 0,
  // One that can't be read is none: the merge waits for the user again.
  signOffs: stored(z.array(SignOff), r.sign_offs_json) ?? [],
  priority: r.priority !== 0,
  manual: r.manual !== 0,
  dueDate: r.due_date,
  attentionRequest:
    r.attention_message !== null && r.attention_actor !== null && r.attention_requested_at !== null
      ? { message: r.attention_message, actor: r.attention_actor, requestedAt: r.attention_requested_at }
      : null,
  suggestedModel: r.suggested_tier ? { tier: r.suggested_tier, reason: r.suggested_reason } : null,
  delivery: r.delivery,
  integrationBranch: r.integration_branch,
  integrationBranchAdopted: r.integration_branch_adopted !== 0,
  targetBranch: r.target_branch,
  integrationMergedAt: r.integration_merged_at,
  movedTo: stored(MovedTo, r.moved_to_json),
  movedFrom: stored(MovedFrom, r.moved_from_json ?? null),
  deletedAt: r.deleted_at,
  runOn: r.run_on,
  ranOn:
    r.ran_on_machine_name !== null
      ? { machineId: r.ran_on_machine_id, name: r.ran_on_machine_name, prefix: r.ran_on_machine_prefix ?? "" }
      : null,
  workingBranch: stored(WorkingBranch, r.working_branch_json),
  origin: stored(TaskOrigin, r.origin_json),
  // One that can't be read is none: the task waits for the owner rather than start on it.
  approval: stored(StoredApproval, r.approval_json),
});

const toRow = (t: TaskRecord): TaskRow => ({
  id: t.id,
  number: t.number,
  number_prefix: t.numberPrefix,
  project_id: t.projectId,
  kind: t.kind,
  parent_id: t.parentId,
  title: t.title,
  description: t.description,
  plan_context: t.planContext,
  status: t.status,
  position: t.position,
  archived_at: t.archivedAt,
  created_by: t.createdBy,
  created_at: t.createdAt,
  updated_at: t.updatedAt,
  status_changed_at: t.statusChangedAt,
  resolution: t.resolution,
  resolved_by_task_id: t.resolvedByTaskId,
  auto_review: t.autoReview === null ? null : t.autoReview ? 1 : 0,
  review_model_json: overrideValue(t.reviewModel) ? JSON.stringify(t.reviewModel) : null,
  pr_reviewers_json: t.prReviewers ? JSON.stringify(t.prReviewers) : null,
  operation_models_json: Object.keys(t.operationModels).length ? JSON.stringify(t.operationModels) : null,
  sail: t.sail === null ? null : t.sail ? 1 : 0,
  auto_merge: t.autoMerge === null ? null : t.autoMerge ? 1 : 0,
  mockup_first: t.mockupFirst ? 1 : 0,
  sign_offs_json: t.signOffs.length ? JSON.stringify(t.signOffs) : null,
  priority: t.priority ? 1 : 0,
  manual: t.manual ? 1 : 0,
  due_date: t.dueDate,
  attention_message: t.attentionRequest?.message ?? null,
  attention_actor: t.attentionRequest?.actor ?? null,
  attention_requested_at: t.attentionRequest?.requestedAt ?? null,
  suggested_tier: t.suggestedModel?.tier ?? null,
  suggested_reason: t.suggestedModel?.reason ?? null,
  delivery: t.delivery,
  integration_branch: t.integrationBranch,
  integration_branch_adopted: t.integrationBranchAdopted ? 1 : 0,
  target_branch: t.targetBranch,
  integration_merged_at: t.integrationMergedAt,
  moved_to_json: t.movedTo ? JSON.stringify(t.movedTo) : null,
  moved_from_json: t.movedFrom ? JSON.stringify(t.movedFrom) : null,
  deleted_at: t.deletedAt,
  run_on: t.runOn,
  ran_on_machine_id: t.ranOn?.machineId ?? null,
  ran_on_machine_name: t.ranOn?.name ?? null,
  ran_on_machine_prefix: t.ranOn?.prefix ?? null,
  working_branch_json: t.workingBranch ? JSON.stringify(t.workingBranch) : null,
  origin_json: t.origin ? JSON.stringify(t.origin) : null,
  approval_json: t.approval ? JSON.stringify(t.approval) : null,
});

export interface TaskFilter {
  projectId?: string;
  status?: TaskStatus;
  includeArchived?: boolean;
  /** Only the tasks flagged for Sail. */
  flagged?: boolean;
  /** Leaves out the tasks of an archived project, as the board does. */
  onBoard?: boolean;
}

/**
 * Typed access to the tasks table. Every read skips tasks in the trash (`deleted_at` set) unless its name says it
 * doesn't (`getAny`, `byNumberAny`, the trash functions), so a deleted task is gone from the board, lookups,
 * relations and every producer without each caller checking.
 */
export function createTasksRepo(sql: Sql) {
  return {
    get(id: string): TaskRecord | null {
      const row = sql.get<TaskRow>("SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL", id);
      return row ? toRecord(row) : null;
    },
    /** The task even when it is in the trash. */
    getAny(id: string): TaskRecord | null {
      const row = sql.get<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
      return row ? toRecord(row) : null;
    },
    byNumber(n: number, prefix = ""): TaskRecord | null {
      const row = sql.get<TaskRow>(
        "SELECT * FROM tasks WHERE number_prefix = ? AND number = ? AND deleted_at IS NULL",
        prefix,
        n,
      );
      return row ? toRecord(row) : null;
    },
    /** The task with number `n` even when it is in the trash: numbers are never reused, so it still owns `n`. */
    byNumberAny(n: number, prefix = ""): TaskRecord | null {
      const row = sql.get<TaskRow>("SELECT * FROM tasks WHERE number_prefix = ? AND number = ?", prefix, n);
      return row ? toRecord(row) : null;
    },
    /**
     * The task a reference names by number (`#42`, `42`, `#E7`, `e7`), in the trash or not, or null when `ref` is no
     * number or names no task. `E27` may be `E` 27 or `E2` 7: the first that is a task wins, shortest prefix first.
     * A machine's number (`#E7`) a migration into Cortex gave a board number to still finds that task.
     */
    byNumberRefAny(ref: string): TaskRecord | null {
      const refs = parseTaskNumberRef(ref);
      for (const { prefix, number } of refs) {
        const task = this.byNumberAny(number, prefix);
        if (task) return task;
      }
      for (const { prefix, number } of refs) {
        if (!prefix) continue;
        const row = sql.get<TaskRow>(
          `SELECT * FROM tasks WHERE moved_from_json IS NOT NULL AND json_extract(moved_from_json, '$.sameBoard') = 1
             AND json_extract(moved_from_json, '$.numberPrefix') = ? AND json_extract(moved_from_json, '$.number') = ?`,
          prefix,
          number,
        );
        if (row) return toRecord(row);
      }
      return null;
    },
    getMany(ids: readonly string[]): TaskRecord[] {
      return sql
        .all<TaskRow>(
          "SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL",
          jsonList(ids),
        )
        .map(toRecord);
    },
    /** Tasks ordered by project lane order, then status and position. */
    list(filter: TaskFilter = {}): TaskRecord[] {
      const where: string[] = ["t.deleted_at IS NULL"];
      const params: string[] = [];
      if (!filter.includeArchived) where.push("t.archived_at IS NULL");
      if (filter.projectId) {
        where.push("t.project_id = ?");
        params.push(filter.projectId);
      }
      if (filter.status) {
        where.push("t.status = ?");
        params.push(filter.status);
      }
      if (filter.flagged) where.push("t.sail = 1");
      if (filter.onBoard) where.push("p.archived_at IS NULL");
      return sql
        .all<TaskRow>(
          `SELECT t.* FROM tasks t JOIN projects p ON p.id = t.project_id WHERE ${where.join(" AND ")}
           ORDER BY p.position, t.project_id, t.status, t.position, t.id`,
          ...params,
        )
        .map(toRecord);
    },
    /** Every task of the project, trashed ones included (deleting the project removes their files too). */
    idsForProject(projectId: string): string[] {
      return sql.all<{ id: string }>("SELECT id FROM tasks WHERE project_id = ?", projectId).map((r) => r.id);
    },
    /** Non-archived tasks in one column, by position. */
    lane(projectId: string, status: TaskStatus): TaskRecord[] {
      return sql
        .all<TaskRow>(
          `SELECT * FROM tasks WHERE project_id = ? AND status = ? AND archived_at IS NULL AND deleted_at IS NULL
           ORDER BY position, id`,
          projectId,
          status,
        )
        .map(toRecord);
    },
    /** Tasks closed against any of `ids` (done by / duplicate of), by number. */
    resolvedBy(ids: readonly string[]): TaskRecord[] {
      return sql
        .all<TaskRow>(
          `SELECT * FROM tasks WHERE resolved_by_task_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
           ORDER BY number_prefix, number`,
          jsonList(ids),
        )
        .map(toRecord);
    },
    /** Children of any of `epicIds`, archived ones included, in lane order (status, then position). */
    childrenOf(epicIds: readonly string[]): TaskRecord[] {
      return sql
        .all<TaskRow>(
          `SELECT * FROM tasks WHERE parent_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
           ORDER BY CASE status WHEN 'backlog' THEN 0 WHEN 'planned' THEN 1 WHEN 'in_progress' THEN 2
             WHEN 'review' THEN 3 ELSE 4 END, position, id`,
          jsonList(epicIds),
        )
        .map(toRecord);
    },
    /** Ids of every child of `epicId`, those in the trash too: what replacing the epic's row must reattach. */
    childIdsAny(epicId: string): string[] {
      return sql.all<{ id: string }>("SELECT id FROM tasks WHERE parent_id = ?", epicId).map((r) => r.id);
    },
    /** Children of `epicId` in the trash with exactly `deletedAt`: the ones deleted together with it. */
    trashedWith(epicId: string, deletedAt: string): TaskRecord[] {
      return sql
        .all<TaskRow>("SELECT * FROM tasks WHERE parent_id = ? AND deleted_at = ? ORDER BY number", epicId, deletedAt)
        .map(toRecord);
    },
    /** Tasks in the trash, most recently deleted first. */
    trashed(): TaskRecord[] {
      return sql
        .all<TaskRow>("SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, number DESC")
        .map(toRecord);
    },
    /** The newest `deleted_at` in the trash, or null when it is empty. */
    latestDeletedAt(): string | null {
      return sql.get<{ at: string | null }>("SELECT max(deleted_at) AS at FROM tasks")?.at ?? null;
    },
    /** Tasks in the trash that went there before `cutoff`: the ones the purge removes. */
    deletedBefore(cutoff: string): TaskRecord[] {
      return sql
        .all<TaskRow>("SELECT * FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY number", cutoff)
        .map(toRecord);
    },
    /** The highest number given out under a machine's prefix, as far as this database knows; 0 when none was. */
    machineCounter(prefix: string): number {
      return (
        sql.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", `machine_task_number:${prefix}`)
          ?.value ?? 0
      );
    },
    /** Raises a prefix's high-water mark to `value`; never lowers it. */
    raiseMachineCounter(prefix: string, value: number): void {
      sql.run(
        `INSERT INTO counters (name, value) VALUES (?, ?)
         ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)`,
        `machine_task_number:${prefix}`,
        value,
      );
    },
    /** Claims the next number under a machine's prefix, for a task made while the board can't be reached. */
    nextMachineNumber(prefix: string): number {
      this.raiseMachineCounter(prefix, 0);
      return sql.get<{ value: number }>(
        "UPDATE counters SET value = value + 1 WHERE name = ? RETURNING value",
        `machine_task_number:${prefix}`,
      )!.value;
    },
    /** Claims the next task number. Call inside the write that inserts the task, so a rollback releases it. */
    nextNumber(): number {
      return sql.get<{ value: number }>(
        "UPDATE counters SET value = value + 1 WHERE name = 'task_number' RETURNING value",
      )!.value;
    },
    insert(t: TaskRecord): void {
      sql.insert("tasks", { ...toRow(t) });
    },
    /** Everything but the origin, which never changes, and the approval, which only `setApproval` writes. */
    update(t: TaskRecord): void {
      const { origin_json: _origin, approval_json: _approval, ...row } = toRow(t);
      sql.update("tasks", row);
    },
    setApproval(id: string, approval: StoredApproval | null): void {
      sql.run("UPDATE tasks SET approval_json = ? WHERE id = ?", approval ? JSON.stringify(approval) : null, id);
    },
    clearApprovals(): void {
      sql.run("UPDATE tasks SET approval_json = NULL");
    },
    /** Tasks approved without a record of what was approved, the trash included (services/approvals.ts' `seal`). */
    unsealed(): TaskRecord[] {
      return sql
        .all<TaskRow>(
          "SELECT * FROM tasks WHERE approval_json IS NOT NULL AND json_extract(approval_json, '$.content') IS NULL",
        )
        .map(toRecord);
    },
    /** Approved tasks of an epic, the trash included (services/approvals.ts' `seal`). */
    approvedInEpics(): TaskRecord[] {
      return sql
        .all<TaskRow>("SELECT * FROM tasks WHERE approval_json IS NOT NULL AND parent_id IS NOT NULL")
        .map(toRecord);
    },
    /** Hard delete; events, plan and links cascade, and tasks closed against it lose the pointer (SET NULL). */
    delete(id: string): void {
      sql.run("DELETE FROM tasks WHERE id = ?", id);
    },
  };
}
