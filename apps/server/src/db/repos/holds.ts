import { Requester, type HeldEditOp, type HeldIntentAction, type TaskReference, type TaskState } from "@repo/contracts";
import { parseJson } from "../database.ts";
import { jsonList, type Sql } from "./sql.ts";

/** A task handed to a machine, as the board stores it. */
export interface HoldRecord {
  taskId: string;
  machineId: string;
  heldAt: string;
  /** The machine's log position when it took the task; its entries for the task up to it are from an earlier hold. */
  afterLogId: number;
  /** The branch its work was last seen on there, as origin has it; null until the machine has said. */
  branch: string | null;
}

/** A task a machine held and lost without being told (see the lost_holds migration). */
export interface LostHoldRecord {
  taskId: string;
  machineId: string;
  lostAt: string;
  /** The task as the machine last had it. */
  state: TaskState;
  reportId: string | null;
  /** The branch its work was last seen on there. */
  branch: string | null;
  /** The task has gone on on a fresh branch since. */
  forked: boolean;
}

/** A task the old install of a replaced machine had worked on (see the machine_join migration). */
export interface ReplacedHoldRecord {
  taskId: string;
  /** The machine, whose place another install has now. */
  machineId: string;
  replacedAt: string;
  /** The branch its work was last seen on there. */
  branch: string | null;
  /** The old install held it to the end: it goes to the replacement by itself. */
  handOver: boolean;
}

/** How far the board has applied a machine's change log. */
export interface FleetSyncRecord {
  machineId: string;
  epoch: string | null;
  appliedLogId: number;
}

/** An edit made on the board to a held task, waiting for its machine. */
export interface HeldEditRecord {
  seq: number;
  id: string;
  taskId: string;
  machineId: string;
  op: HeldEditOp;
  args: unknown[];
  ids: string[];
  references: TaskReference[];
  /** The Logbook entries the board wrote when it showed the edit; the machine's own replace them. */
  eventIds: number[];
  /** The machine's log position carrying the outcome; null while the edit hasn't reached it. */
  settledHead: number | null;
  createdAt: string;
}

interface HoldRow {
  task_id: string;
  machine_id: string;
  held_at: string;
  after_log_id: number;
  branch: string | null;
}

interface LostHoldRow {
  task_id: string;
  machine_id: string;
  lost_at: string;
  state_json: string;
  report_id: string | null;
  branch: string | null;
  forked: number;
}

interface ReplacedHoldRow {
  task_id: string;
  machine_id: string;
  replaced_at: string;
  branch: string | null;
  hand_over: number;
}

interface EditRow {
  seq: number;
  id: string;
  task_id: string;
  machine_id: string;
  op: HeldEditOp;
  args_json: string;
  ids_json: string;
  references_json: string;
  event_ids_json: string;
  settled_head: number | null;
  created_at: string;
}

/** What an archive, delete or move waits on: a held task's return (see the held_intents migration). */
export interface HeldIntentRecord {
  seq: number;
  id: string;
  /** Rows recorded together; the action is done once the last of them is back. */
  groupId: string;
  /** The held task it waits for. */
  taskId: string;
  /** The task it is done to: the held task, or its epic. For a project's action, the held task (`args.projectId`). */
  targetId: string;
  action: HeldIntentAction;
  args: HeldIntentArgs;
  actor: string;
  /** Whose credential asked: it is carried out as theirs, not as whoever's request the task came back in. */
  requester: Requester | null;
  requestedAt: string;
}

export interface HeldIntentArgs {
  /** move_project: where to, and the epic there when one was given with it. archive_project, delete_project: which. */
  projectId?: string;
  epicId?: string | null;
  /** delete of an epic: its tasks go with it. */
  withTasks?: boolean;
}

interface IntentRow {
  seq: number;
  id: string;
  group_id: string;
  task_id: string;
  target_id: string;
  action: HeldIntentAction;
  args_json: string;
  actor: string;
  requester_json: string | null;
  requested_at: string;
}

const toIntent = (r: IntentRow): HeldIntentRecord => ({
  seq: r.seq,
  id: r.id,
  groupId: r.group_id,
  taskId: r.task_id,
  targetId: r.target_id,
  action: r.action,
  args: parseJson<HeldIntentArgs>(r.args_json) ?? {},
  actor: r.actor,
  requester: Requester.safeParse(parseJson(r.requester_json)).data ?? null,
  requestedAt: r.requested_at,
});

const toHold = (r: HoldRow): HoldRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  heldAt: r.held_at,
  afterLogId: r.after_log_id,
  branch: r.branch,
});

const toLost = (r: LostHoldRow): LostHoldRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  lostAt: r.lost_at,
  state: parseJson<TaskState>(r.state_json)!,
  reportId: r.report_id,
  branch: r.branch,
  forked: r.forked !== 0,
});

const toReplaced = (r: ReplacedHoldRow): ReplacedHoldRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  replacedAt: r.replaced_at,
  branch: r.branch,
  handOver: r.hand_over !== 0,
});

const toEdit = (r: EditRow): HeldEditRecord => ({
  seq: r.seq,
  id: r.id,
  taskId: r.task_id,
  machineId: r.machine_id,
  op: r.op,
  args: parseJson<unknown[]>(r.args_json) ?? [],
  ids: parseJson<string[]>(r.ids_json) ?? [],
  references: parseJson<TaskReference[]>(r.references_json) ?? [],
  eventIds: parseJson<number[]>(r.event_ids_json) ?? [],
  settledHead: r.settled_head,
  createdAt: r.created_at,
});

/** Typed access to what a board keeps about tasks its machines hold: the holds, the log positions, the edit queue. */
export function createHoldsRepo(sql: Sql) {
  return {
    get(taskId: string): HoldRecord | null {
      const row = sql.get<HoldRow>("SELECT * FROM task_holds WHERE task_id = ?", taskId);
      return row ? toHold(row) : null;
    },
    forTasks(taskIds: readonly string[]): Map<string, HoldRecord> {
      const rows = sql.all<HoldRow>(
        "SELECT * FROM task_holds WHERE task_id IN (SELECT value FROM json_each(?))",
        jsonList(taskIds),
      );
      return new Map(rows.map((r) => [r.task_id, toHold(r)]));
    },
    forMachine(machineId: string): HoldRecord[] {
      return sql.all<HoldRow>("SELECT * FROM task_holds WHERE machine_id = ? ORDER BY held_at", machineId).map(toHold);
    },
    /** How many tasks of a project are held, by any machine. */
    countInProject(projectId: string): number {
      return (
        sql.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM task_holds h JOIN tasks t ON t.id = h.task_id WHERE t.project_id = ?",
          projectId,
        )?.n ?? 0
      );
    },
    /** The tasks of a project a machine holds, by number. */
    heldInProject(projectId: string): string[] {
      return sql
        .all<{ task_id: string }>(
          `SELECT h.task_id FROM task_holds h JOIN tasks t ON t.id = h.task_id WHERE t.project_id = ?
           ORDER BY t.number_prefix, t.number`,
          projectId,
        )
        .map((r) => r.task_id);
    },
    any(): boolean {
      return sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM task_holds")!.n > 0;
    },
    insert(hold: Omit<HoldRecord, "branch">): void {
      sql.run(
        "INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, ?)",
        hold.taskId,
        hold.machineId,
        hold.heldAt,
        hold.afterLogId,
      );
    },
    setBranch(taskId: string, branch: string): void {
      sql.run("UPDATE task_holds SET branch = ? WHERE task_id = ?", branch, taskId);
    },
    /** The task as the machine last had it, when edits made here have moved the board's copy on; else null. */
    base(taskId: string): TaskState | null {
      const row = sql.get<{ base_json: string | null }>("SELECT base_json FROM task_holds WHERE task_id = ?", taskId);
      return parseJson<TaskState>(row?.base_json ?? null);
    },
    setBase(taskId: string, base: TaskState | null): void {
      sql.run("UPDATE task_holds SET base_json = ? WHERE task_id = ?", base && JSON.stringify(base), taskId);
    },
    /** Forgets where a machine's holds started in its log: the log is another one now, and its ids start again. */
    resetLogPositions(machineId: string): void {
      sql.run("UPDATE task_holds SET after_log_id = 0 WHERE machine_id = ?", machineId);
    },
    delete(taskId: string): boolean {
      return Number(sql.run("DELETE FROM task_holds WHERE task_id = ?", taskId).changes) > 0;
    },

    lost(taskId: string, machineId: string): LostHoldRecord | null {
      const row = sql.get<LostHoldRow>(
        "SELECT * FROM lost_holds WHERE task_id = ? AND machine_id = ?",
        taskId,
        machineId,
      );
      return row ? toLost(row) : null;
    },
    /** Records the loss, or what its row now says. */
    setLost(lost: LostHoldRecord): void {
      sql.run(
        `INSERT INTO lost_holds (task_id, machine_id, lost_at, state_json, report_id, branch, forked)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET lost_at = excluded.lost_at, state_json = excluded.state_json,
           report_id = excluded.report_id, branch = excluded.branch, forked = excluded.forked`,
        lost.taskId,
        lost.machineId,
        lost.lostAt,
        JSON.stringify(lost.state),
        lost.reportId,
        lost.branch,
        lost.forked ? 1 : 0,
      );
    },
    /** The task's losses since which it hasn't gone on on a fresh branch, the latest first. */
    unforked(taskId: string): LostHoldRecord[] {
      return sql
        .all<LostHoldRow>("SELECT * FROM lost_holds WHERE task_id = ? AND forked = 0 ORDER BY lost_at DESC", taskId)
        .map(toLost);
    },
    setForked(taskId: string): void {
      sql.run("UPDATE lost_holds SET forked = 1 WHERE task_id = ?", taskId);
      sql.run("DELETE FROM replaced_holds WHERE task_id = ?", taskId);
    },
    /** Every machine's loss of the task it hasn't let go of yet, the oldest first. */
    lostOf(taskId: string): LostHoldRecord[] {
      return sql.all<LostHoldRow>("SELECT * FROM lost_holds WHERE task_id = ? ORDER BY lost_at", taskId).map(toLost);
    },
    /** lostOf for several tasks at once, by task. */
    lostForTasks(taskIds: readonly string[]): Map<string, LostHoldRecord[]> {
      const rows = sql.all<LostHoldRow>(
        "SELECT * FROM lost_holds WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY lost_at",
        jsonList(taskIds),
      );
      const byTask = new Map<string, LostHoldRecord[]>();
      for (const row of rows) byTask.set(row.task_id, [...(byTask.get(row.task_id) ?? []), toLost(row)]);
      return byTask;
    },
    deleteLost(taskId: string, machineId: string): void {
      sql.run("DELETE FROM lost_holds WHERE task_id = ? AND machine_id = ?", taskId, machineId);
    },
    lostBy(machineId: string): string[] {
      return sql
        .all<{ task_id: string }>("SELECT task_id FROM lost_holds WHERE machine_id = ?", machineId)
        .map((r) => r.task_id);
    },
    /** The machine's losses a task hasn't gone on from yet, on a fresh branch. */
    unforkedBy(machineId: string): LostHoldRecord[] {
      return sql
        .all<LostHoldRow>("SELECT * FROM lost_holds WHERE machine_id = ? AND forked = 0", machineId)
        .map(toLost);
    },

    replaced(taskId: string): ReplacedHoldRecord | null {
      const row = sql.get<ReplacedHoldRow>("SELECT * FROM replaced_holds WHERE task_id = ?", taskId);
      return row ? toReplaced(row) : null;
    },
    replacedOn(machineId: string): ReplacedHoldRecord[] {
      return sql
        .all<ReplacedHoldRow>("SELECT * FROM replaced_holds WHERE machine_id = ? ORDER BY replaced_at", machineId)
        .map(toReplaced);
    },
    setReplaced(hold: ReplacedHoldRecord): void {
      sql.run(
        `INSERT INTO replaced_holds (task_id, machine_id, replaced_at, branch, hand_over) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (task_id) DO UPDATE SET machine_id = excluded.machine_id, replaced_at = excluded.replaced_at,
           branch = coalesce(excluded.branch, branch), hand_over = excluded.hand_over`,
        hold.taskId,
        hold.machineId,
        hold.replacedAt,
        hold.branch,
        hold.handOver ? 1 : 0,
      );
    },

    sync(machineId: string): FleetSyncRecord {
      const row = sql.get<{ epoch: string | null; applied_log_id: number }>(
        "SELECT epoch, applied_log_id FROM fleet_sync WHERE machine_id = ?",
        machineId,
      );
      return { machineId, epoch: row?.epoch ?? null, appliedLogId: row?.applied_log_id ?? 0 };
    },
    setSync(record: FleetSyncRecord): void {
      sql.run(
        `INSERT INTO fleet_sync (machine_id, epoch, applied_log_id) VALUES (?, ?, ?)
         ON CONFLICT (machine_id) DO UPDATE SET epoch = excluded.epoch, applied_log_id = excluded.applied_log_id`,
        record.machineId,
        record.epoch,
        record.appliedLogId,
      );
    },

    edit(id: string): HeldEditRecord | null {
      const row = sql.get<EditRow>("SELECT * FROM held_edits WHERE id = ?", id);
      return row ? toEdit(row) : null;
    },
    /** A machine's edits in the order they were made. */
    editsForMachine(machineId: string): HeldEditRecord[] {
      return sql.all<EditRow>("SELECT * FROM held_edits WHERE machine_id = ? ORDER BY seq", machineId).map(toEdit);
    },
    editsForTask(taskId: string): HeldEditRecord[] {
      return sql.all<EditRow>("SELECT * FROM held_edits WHERE task_id = ? ORDER BY seq", taskId).map(toEdit);
    },
    /** How many edits wait per task: those the machine hasn't answered yet. */
    waitingFor(taskIds: readonly string[]): Map<string, number> {
      const rows = sql.all<{ task_id: string; n: number }>(
        `SELECT task_id, COUNT(*) AS n FROM held_edits
         WHERE task_id IN (SELECT value FROM json_each(?)) AND settled_head IS NULL GROUP BY task_id`,
        jsonList(taskIds),
      );
      return new Map(rows.map((r) => [r.task_id, r.n]));
    },
    insertEdit(edit: Omit<HeldEditRecord, "seq">): void {
      sql.run(
        `INSERT INTO held_edits (id, task_id, machine_id, op, args_json, ids_json, references_json, event_ids_json,
           settled_head, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        edit.id,
        edit.taskId,
        edit.machineId,
        edit.op,
        JSON.stringify(edit.args),
        JSON.stringify(edit.ids),
        JSON.stringify(edit.references),
        JSON.stringify(edit.eventIds),
        edit.settledHead,
        edit.createdAt,
      );
    },
    settleEdit(id: string, head: number): void {
      sql.run("UPDATE held_edits SET settled_head = ? WHERE id = ?", head, id);
    },
    deleteEdit(id: string): void {
      sql.run("DELETE FROM held_edits WHERE id = ?", id);
    },
    deleteEvents(ids: readonly number[]): void {
      sql.run("DELETE FROM logbook_entries WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
    },

    intent(id: string): HeldIntentRecord | null {
      const row = sql.get<IntentRow>("SELECT * FROM held_intents WHERE id = ?", id);
      return row ? toIntent(row) : null;
    },
    /** The actions waiting for these held tasks, oldest first. */
    intentsFor(taskIds: readonly string[]): HeldIntentRecord[] {
      return sql
        .all<IntentRow>(
          "SELECT * FROM held_intents WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY seq",
          jsonList(taskIds),
        )
        .map(toIntent);
    },
    /** The actions to be done to these tasks, whichever held task each waits for. */
    intentsOn(targetIds: readonly string[]): HeldIntentRecord[] {
      return sql
        .all<IntentRow>(
          "SELECT * FROM held_intents WHERE target_id IN (SELECT value FROM json_each(?)) ORDER BY seq",
          jsonList(targetIds),
        )
        .map(toIntent);
    },
    /** The archives and deletes of these projects waiting for held tasks of theirs, oldest first. */
    intentsForProjects(projectIds: readonly string[]): HeldIntentRecord[] {
      return sql
        .all<IntentRow>(
          `SELECT * FROM held_intents WHERE action IN ('archive_project', 'delete_project')
           AND json_extract(args_json, '$.projectId') IN (SELECT value FROM json_each(?)) ORDER BY seq`,
          jsonList(projectIds),
        )
        .map(toIntent);
    },
    intentGroup(groupId: string): HeldIntentRecord[] {
      return sql.all<IntentRow>("SELECT * FROM held_intents WHERE group_id = ? ORDER BY seq", groupId).map(toIntent);
    },
    /** Tasks with an action waiting that no machine holds any more: theirs are due. */
    releasedWithIntents(): string[] {
      return sql
        .all<{ task_id: string }>(
          `SELECT task_id FROM held_intents WHERE task_id NOT IN (SELECT task_id FROM task_holds)
           GROUP BY task_id ORDER BY min(seq)`,
        )
        .map((r) => r.task_id);
    },
    insertIntent(intent: Omit<HeldIntentRecord, "seq">): void {
      sql.run(
        `INSERT INTO held_intents (id, group_id, task_id, target_id, action, args_json, actor, requester_json,
           requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        intent.id,
        intent.groupId,
        intent.taskId,
        intent.targetId,
        intent.action,
        JSON.stringify(intent.args),
        intent.actor,
        intent.requester ? JSON.stringify(intent.requester) : null,
        intent.requestedAt,
      );
    },
    deleteIntent(id: string): void {
      sql.run("DELETE FROM held_intents WHERE id = ?", id);
    },
    deleteIntentGroup(groupId: string): void {
      sql.run("DELETE FROM held_intents WHERE group_id = ?", groupId);
    },
    deleteIntentsFor(taskId: string): void {
      sql.run("DELETE FROM held_intents WHERE task_id = ?", taskId);
    },
  };
}
