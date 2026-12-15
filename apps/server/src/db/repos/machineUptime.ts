import type { Sql } from "./sql.ts";

/** A machine's time online on one day, of the time the board watched (ADR 0039). */
export interface UptimeDay {
  /** YYYY-MM-DD, UTC. */
  day: string;
  onlineMs: number;
  watchedMs: number;
}

export function createMachineUptimeRepo(sql: Sql) {
  return {
    add(machineId: string, day: string, onlineMs: number, watchedMs: number): void {
      sql.run(
        `INSERT INTO machine_uptime (machine_id, day, online_ms, watched_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT (machine_id, day) DO UPDATE SET online_ms = online_ms + excluded.online_ms,
           watched_ms = watched_ms + excluded.watched_ms`,
        machineId,
        day,
        Math.round(onlineMs),
        Math.round(watchedMs),
      );
    },
    /** The machine's days from `fromDay` on, oldest first. */
    since(machineId: string, fromDay: string): UptimeDay[] {
      return sql
        .all<{ day: string; online_ms: number; watched_ms: number }>(
          "SELECT day, online_ms, watched_ms FROM machine_uptime WHERE machine_id = ? AND day >= ? ORDER BY day",
          machineId,
          fromDay,
        )
        .map((r) => ({ day: r.day, onlineMs: r.online_ms, watchedMs: r.watched_ms }));
    },
    /** Forgets the days before `day`. */
    prune(day: string): void {
      sql.run("DELETE FROM machine_uptime WHERE day < ?", day);
    },
  };
}
