import { jsonList, type Sql } from "./sql.ts";

/** The machine picked for a task on Any machine (ADR 0039). */
export interface MachinePickRecord {
  taskId: string;
  /** Null once the task left the machine, or the hand-over failed. */
  machineId: string | null;
  machineName: string;
  reason: string;
  pickedAt: string;
}

interface Row {
  task_id: string;
  machine_id: string | null;
  machine_name: string;
  reason: string;
  picked_at: string;
}

const recordOf = (r: Row): MachinePickRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  machineName: r.machine_name,
  reason: r.reason,
  pickedAt: r.picked_at,
});

export function createMachinePicksRepo(sql: Sql) {
  return {
    get(taskId: string): MachinePickRecord | null {
      const row = sql.get<Row>("SELECT * FROM machine_picks WHERE task_id = ?", taskId);
      return row ? recordOf(row) : null;
    },
    forTasks(taskIds: readonly string[]): Map<string, MachinePickRecord> {
      const rows = sql.all<Row>(
        "SELECT * FROM machine_picks WHERE task_id IN (SELECT value FROM json_each(?))",
        jsonList(taskIds),
      );
      return new Map(rows.map((r) => [r.task_id, recordOf(r)]));
    },
    /** Standing picks whose machine doesn't hold the task: hand-overs a restart cut short. */
    standingUnheld(): string[] {
      return sql
        .all<{ task_id: string }>(
          `SELECT p.task_id FROM machine_picks p WHERE p.machine_id IS NOT NULL AND NOT EXISTS
             (SELECT 1 FROM task_holds h WHERE h.task_id = p.task_id AND h.machine_id = p.machine_id)`,
        )
        .map((r) => r.task_id);
    },
    put(pick: MachinePickRecord): void {
      sql.run(
        `INSERT INTO machine_picks (task_id, machine_id, machine_name, reason, picked_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (task_id) DO UPDATE SET machine_id = excluded.machine_id, machine_name = excluded.machine_name,
           reason = excluded.reason, picked_at = excluded.picked_at`,
        pick.taskId,
        pick.machineId,
        pick.machineName,
        pick.reason,
        pick.pickedAt,
      );
    },
    delete(taskId: string): void {
      sql.run("DELETE FROM machine_picks WHERE task_id = ?", taskId);
    },
  };
}
