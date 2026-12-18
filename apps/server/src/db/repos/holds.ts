import { jsonList, type Sql } from "./sql.ts";

/** A task handed to a machine, as Cortex stores it. */
export interface HoldRecord {
  taskId: string;
  machineId: string;
  heldAt: string;
}

/** A task a machine held and lost without being told yet (see the lost_holds migration). */
export interface LostHoldRecord {
  taskId: string;
  machineId: string;
  lostAt: string;
}

/** How far Cortex has applied a machine's change log. */
export interface FleetSyncRecord {
  machineId: string;
  epoch: string | null;
  appliedLogId: number;
}

interface HoldRow {
  task_id: string;
  machine_id: string;
  held_at: string;
}

const toHold = (r: HoldRow): HoldRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  heldAt: r.held_at,
});

/** Typed access to what Cortex keeps about tasks on its machines: the holds, the losses, the log positions. */
export function createHoldsRepo(sql: Sql) {
  /**
   * Per task, how many times its hold was placed or ended in this process: a start sent under one hold compares it
   * before each POST (fleet.md#the-dispatch-fence). In memory, as nothing sent outlives the process that sent it.
   */
  const generations = new Map<string, number>();
  const bump = (taskId: string) => generations.set(taskId, (generations.get(taskId) ?? 0) + 1);
  return {
    generation: (taskId: string): number => generations.get(taskId) ?? 0,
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
    insert(hold: HoldRecord): void {
      bump(hold.taskId);
      sql.run(
        "INSERT INTO task_holds (task_id, machine_id, held_at) VALUES (?, ?, ?)",
        hold.taskId,
        hold.machineId,
        hold.heldAt,
      );
    },
    delete(taskId: string): boolean {
      bump(taskId);
      return Number(sql.run("DELETE FROM task_holds WHERE task_id = ?", taskId).changes) > 0;
    },

    lost(taskId: string, machineId: string): LostHoldRecord | null {
      const row = sql.get<{ lost_at: string }>(
        "SELECT lost_at FROM lost_holds WHERE task_id = ? AND machine_id = ?",
        taskId,
        machineId,
      );
      return row ? { taskId, machineId, lostAt: row.lost_at } : null;
    },
    /** Records the loss, or when it happened again. */
    setLost(lost: LostHoldRecord): void {
      sql.run(
        `INSERT INTO lost_holds (task_id, machine_id, lost_at) VALUES (?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET lost_at = excluded.lost_at`,
        lost.taskId,
        lost.machineId,
        lost.lostAt,
      );
    },
    /** The machines that lost the task and haven't been told yet, the earliest loss first. */
    lostOf(taskId: string): string[] {
      return sql
        .all<{ machine_id: string }>("SELECT machine_id FROM lost_holds WHERE task_id = ? ORDER BY lost_at", taskId)
        .map((r) => r.machine_id);
    },
    deleteLost(taskId: string, machineId: string): void {
      sql.run("DELETE FROM lost_holds WHERE task_id = ? AND machine_id = ?", taskId, machineId);
    },
    lostBy(machineId: string): string[] {
      return sql
        .all<{ task_id: string }>("SELECT task_id FROM lost_holds WHERE machine_id = ?", machineId)
        .map((r) => r.task_id);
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
  };
}
