import { jsonList, type Sql } from "./sql.ts";

/** The machine picked for a task on Any machine (ADR 0039). */
export interface MachinePickRecord {
  taskId: string;
  /** Null once the machine lost it before the go-ahead, or the hand-over failed. */
  machineId: string | null;
  machineName: string;
  reason: string;
  pickedAt: string;
  goAheadAt: string | null;
  /** Machines that lost it before the go-ahead. */
  dropped: string[];
}

interface Row {
  task_id: string;
  machine_id: string | null;
  machine_name: string;
  reason: string;
  picked_at: string;
  go_ahead_at: string | null;
  dropped_json: string;
}

const recordOf = (r: Row): MachinePickRecord => ({
  taskId: r.task_id,
  machineId: r.machine_id,
  machineName: r.machine_name,
  reason: r.reason,
  pickedAt: r.picked_at,
  goAheadAt: r.go_ahead_at,
  dropped: JSON.parse(r.dropped_json) as string[],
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
        `INSERT INTO machine_picks (task_id, machine_id, machine_name, reason, picked_at, go_ahead_at, dropped_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id) DO UPDATE SET machine_id = excluded.machine_id, machine_name = excluded.machine_name,
           reason = excluded.reason, picked_at = excluded.picked_at, go_ahead_at = excluded.go_ahead_at,
           dropped_json = excluded.dropped_json`,
        pick.taskId,
        pick.machineId,
        pick.machineName,
        pick.reason,
        pick.pickedAt,
        pick.goAheadAt,
        JSON.stringify(pick.dropped),
      );
    },
    delete(taskId: string): void {
      sql.run("DELETE FROM machine_picks WHERE task_id = ?", taskId);
    },
  };
}
