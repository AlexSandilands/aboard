import { FENCE_COUNT_MAX, FENCE_LIMIT, type TaskLink } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { parseJson } from "../database.ts";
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

/**
 * What a machine is still to be told it lost, or that a restore took off the board (`gone`): the fence count of the
 * loss, which its give-up carries, and the links to stop beside the task's own (a restore's, from before it).
 */
export interface LossRecord {
  taskId: string;
  machineId: string;
  seq: number;
  links: TaskLink[];
  gone: boolean;
}

/** One session or thread, whichever list it came from: a link's own id differs between a board and its backup. */
const stopKey = (link: TaskLink): string =>
  link.kind === "t3_thread"
    ? `thread:${link.ref.threadId}`
    : link.kind === "agent_session"
      ? `session:${link.ref.sessionId}`
      : `link:${link.id}`;

/**
 * What a machine is to stop of a task, from each list in turn, each once: the links a restore saved for an earlier
 * loss are still to be stopped when another restore replaces the task again.
 */
export function mergeStopLinks(...lists: ReadonlyArray<readonly TaskLink[]>): TaskLink[] {
  const seen = new Set<string>();
  const out: TaskLink[] = [];
  for (const link of lists.flat()) {
    if (seen.has(stopKey(link))) continue;
    seen.add(stopKey(link));
    out.push(link);
  }
  return out;
}

/** A leave Cortex gave a machine to start a task's work (ADR 0048): at which fence count, and when it answered. */
export interface StartGrantRecord {
  taskId: string;
  machineId: string;
  machineName: string;
  fence: number;
  grantedAt: string;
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
   * before each POST (fleet.md#the-dispatch-fence). In memory, as nothing sent outlives the process that sent it, and
   * put back if the write that moved it rolls back: a refused restore leaves a start on its way under the hold it kept.
   */
  const generations = new Map<string, number>();
  const bump = (taskId: string) => {
    const was = generations.get(taskId);
    generations.set(taskId, (was ?? 0) + 1);
    sql.onRollback(() => (was === undefined ? generations.delete(taskId) : generations.set(taskId, was)));
  };
  /**
   * Moves the task's fence count on by one and returns it; a stop marks it as the last stop's too. Strictly: never a
   * tie with a count given before. Past `FENCE_COUNT_MAX` that can't be done exactly, so it throws instead (fail
   * closed): nothing is placed, lost or stopped under a count that ties.
   */
  const bumpFence = (taskId: string, stop = false): number => {
    const now = sql.get<{ seq: number }>("SELECT seq FROM task_fences WHERE task_id = ?", taskId)?.seq ?? 0;
    if (now >= FENCE_COUNT_MAX) {
      throw new AppError("CONFLICT", "This task's fence count can't be moved on any further; restore it from a backup");
    }
    return sql.get<{ seq: number }>(
      `INSERT INTO task_fences (task_id, seq, stopped_seq) VALUES (?, 1, ?)
       ON CONFLICT (task_id) DO UPDATE SET seq = seq + 1,
         stopped_seq = CASE WHEN ? THEN seq + 1 ELSE stopped_seq END
       RETURNING seq`,
      taskId,
      stop ? 1 : 0,
      stop ? 1 : 0,
    )!.seq;
  };
  return {
    generation: (taskId: string): number => generations.get(taskId) ?? 0,
    /** The task's fence count now (task_fences): 0 for one nothing was done to yet. */
    fence(taskId: string): number {
      return sql.get<{ seq: number }>("SELECT seq FROM task_fences WHERE task_id = ?", taskId)?.seq ?? 0;
    },
    /** The count at the task's last stop. */
    stoppedFence(taskId: string): number {
      return sql.get<{ s: number }>("SELECT stopped_seq AS s FROM task_fences WHERE task_id = ?", taskId)?.s ?? 0;
    },
    bumpFence,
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
      bumpFence(hold.taskId);
      sql.run(
        "INSERT INTO task_holds (task_id, machine_id, held_at) VALUES (?, ?, ?)",
        hold.taskId,
        hold.machineId,
        hold.heldAt,
      );
    },
    delete(taskId: string): boolean {
      bump(taskId);
      bumpFence(taskId);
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
    /**
     * Records the loss, or when it happened again, under a fence count of its own: what was sent to the machine before
     * it is refused there. `links`: what to stop there beside the task's own, for a restore that replaced them.
     */
    setLost(lost: LostHoldRecord, links: readonly TaskLink[] | null = null): void {
      const seq = bumpFence(lost.taskId);
      sql.run(
        `INSERT INTO lost_holds (task_id, machine_id, lost_at, seq, links_json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET lost_at = excluded.lost_at, seq = excluded.seq,
           links_json = COALESCE(excluded.links_json, links_json)`,
        lost.taskId,
        lost.machineId,
        lost.lostAt,
        seq,
        links ? JSON.stringify(links) : null,
      );
    },
    /** A task a restore took off the board while the machine held it or was still to give it up: told by its id. */
    setGone(taskId: string, machineId: string, links: readonly TaskLink[]): void {
      const seq = bumpFence(taskId);
      sql.run(
        `INSERT INTO gone_holds (task_id, machine_id, seq, links_json) VALUES (?, ?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET seq = excluded.seq, links_json = excluded.links_json`,
        taskId,
        machineId,
        seq,
        JSON.stringify(links),
      );
    },
    /** What the machine is still to be told of the task: a loss, or the task gone; null when nothing. */
    loss(taskId: string, machineId: string): LossRecord | null {
      const lost = sql.get<{ seq: number; links_json: string | null }>(
        "SELECT seq, links_json FROM lost_holds WHERE task_id = ? AND machine_id = ?",
        taskId,
        machineId,
      );
      if (lost) {
        const links = (lost.links_json ? parseJson<TaskLink[]>(lost.links_json) : null) ?? [];
        return { taskId, machineId, seq: lost.seq, links, gone: false };
      }
      const gone = sql.get<{ seq: number; links_json: string }>(
        "SELECT seq, links_json FROM gone_holds WHERE task_id = ? AND machine_id = ?",
        taskId,
        machineId,
      );
      if (!gone) return null;
      return { taskId, machineId, seq: gone.seq, links: parseJson<TaskLink[]>(gone.links_json) ?? [], gone: true };
    },
    /** The machines a restore took the task away from, still to be told it is gone. */
    goneOf(taskId: string): string[] {
      return sql
        .all<{ machine_id: string }>("SELECT machine_id FROM gone_holds WHERE task_id = ?", taskId)
        .map((r) => r.machine_id);
    },
    goneBy(machineId: string): string[] {
      return sql
        .all<{ task_id: string }>("SELECT task_id FROM gone_holds WHERE machine_id = ?", machineId)
        .map((r) => r.task_id);
    },
    deleteGone(taskId: string, machineId: string): void {
      sql.run("DELETE FROM gone_holds WHERE task_id = ? AND machine_id = ?", taskId, machineId);
    },
    /** On a machine: Cortex took the task from it or stopped it at `fence`. Only ever raised. */
    revoke(taskId: string, fence: number): void {
      sql.run(
        `INSERT INTO revoked_fences (task_id, below) VALUES (?, ?)
         ON CONFLICT (task_id) DO UPDATE SET below = max(below, excluded.below)`,
        taskId,
        fence,
      );
    },
    /** On a machine: the count below which nothing sent for the task starts. */
    revokedBelow(taskId: string): number {
      return sql.get<{ below: number }>("SELECT below FROM revoked_fences WHERE task_id = ?", taskId)?.below ?? 0;
    },
    /** On a machine: every task's count it refuses below. */
    revokedAll(): Array<{ taskId: string; below: number }> {
      return sql
        .all<{ task_id: string; below: number }>("SELECT task_id, below FROM revoked_fences ORDER BY task_id")
        .map((r) => ({ taskId: r.task_id, below: r.below }));
    },
    /**
     * Brings any count past `FENCE_COUNT_MAX` (one no board could count on from exactly, from a build before the limits)
     * back to `FENCE_LIMIT`, where the board's own counting has all the room it needs. Every count up to
     * `FENCE_COUNT_MAX` is left as it is: the board's own counts go above `FENCE_LIMIT`, and never go back. Answers how
     * many tasks it changed.
     */
    capFences(): number {
      return Number(
        sql.run(
          `UPDATE task_fences SET seq = min(seq, ${FENCE_LIMIT}), stopped_seq = min(stopped_seq, ${FENCE_LIMIT})
           WHERE seq > ${FENCE_COUNT_MAX} OR stopped_seq > ${FENCE_COUNT_MAX}`,
        ).changes,
      );
    },
    /**
     * On Cortex: raises the task's counts to at least `floor`, a count a machine refuses below. Both: what was sent
     * under a lower count is as good as stopped there.
     */
    raiseFence(taskId: string, floor: number): void {
      sql.run(
        `INSERT INTO task_fences (task_id, seq, stopped_seq) VALUES (?, ?, ?)
         ON CONFLICT (task_id) DO UPDATE SET seq = max(seq, excluded.seq), stopped_seq = max(stopped_seq, excluded.seq)`,
        taskId,
        floor,
        floor,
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

    /** Writes down a start grant, the machine's last one of the task replacing any earlier. */
    putGrant(grant: StartGrantRecord): void {
      sql.run(
        `INSERT INTO start_grants (task_id, machine_id, machine_name, fence, granted_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET machine_name = excluded.machine_name, fence = excluded.fence,
           granted_at = excluded.granted_at`,
        // A carried row stays carried (`carried` is left as it was): its grant may still be used in the other board's
        // store there, and the newer time only makes it last longer.
        grant.taskId,
        grant.machineId,
        grant.machineName,
        grant.fence,
        grant.grantedAt,
      );
    },
    /** The task's start grants, by machine, that were given after `since`. */
    grantsOf(taskId: string, since: string): StartGrantRecord[] {
      return sql
        .all<{ machine_id: string; machine_name: string; fence: number; granted_at: string }>(
          `SELECT machine_id, machine_name, fence, granted_at FROM start_grants
           WHERE task_id = ? AND granted_at > ? ORDER BY granted_at`,
          taskId,
          since,
        )
        .map((r) => ({
          taskId,
          machineId: r.machine_id,
          machineName: r.machine_name,
          fence: r.fence,
          grantedAt: r.granted_at,
        }));
    },
    /**
     * Per task, the latest grant given below its count now (before it was placed, taken or stopped since), or to a
     * machine removed since, to a machine other than the one holding it: one that may still start it until that grant
     * runs out.
     */
    movingFor(taskIds: readonly string[]): Map<string, StartGrantRecord> {
      const rows = sql.all<{
        task_id: string;
        machine_id: string;
        machine_name: string;
        fence: number;
        granted_at: string;
      }>(
        `SELECT g.task_id, g.machine_id, g.machine_name, g.fence, g.granted_at FROM start_grants g
         LEFT JOIN task_fences f ON f.task_id = g.task_id
         LEFT JOIN task_holds h ON h.task_id = g.task_id
         WHERE g.task_id IN (SELECT value FROM json_each(?))
           AND (g.fence < coalesce(f.seq, 0) OR NOT EXISTS (SELECT 1 FROM fleet m WHERE m.id = g.machine_id))
           AND g.machine_id IS NOT h.machine_id
         ORDER BY g.granted_at`,
        jsonList(taskIds),
      );
      return new Map(
        rows.map((r) => [
          r.task_id,
          {
            taskId: r.task_id,
            machineId: r.machine_id,
            machineName: r.machine_name,
            fence: r.fence,
            grantedAt: r.granted_at,
          },
        ]),
      );
    },
    /**
     * The machine said it keeps the task's count at `below` or more: its grants under it are over. Not one carried from
     * another board, which the machine asked of that board's store, not this one's.
     */
    dropGrants(taskId: string, machineId: string, below: number): void {
      sql.run(
        "DELETE FROM start_grants WHERE task_id = ? AND machine_id = ? AND fence < ? AND carried = 0",
        taskId,
        machineId,
        below,
      );
    },
    /** When the machine's grant of the task was given; null when it has none. */
    grantedAt(taskId: string, machineId: string): string | null {
      return (
        sql.get<{ granted_at: string }>(
          "SELECT granted_at FROM start_grants WHERE task_id = ? AND machine_id = ?",
          taskId,
          machineId,
        )?.granted_at ?? null
      );
    },
    /**
     * Drops the machine's grant of the task if it is still the one given at `grantedAt`: one carried from another board
     * only with `carried` (it ran out), as what the machine says here is of this board's store.
     */
    dropGrantGivenAt(taskId: string, machineId: string, grantedAt: string, opts: { carried?: boolean } = {}): void {
      sql.run(
        `DELETE FROM start_grants WHERE task_id = ? AND machine_id = ? AND granted_at = ?${opts.carried ? "" : " AND carried = 0"}`,
        taskId,
        machineId,
        grantedAt,
      );
    },
    /** A stop sent to the machine at `below`, owed until it has kept it; the higher of two stays. */
    putOwedStop(taskId: string, machineId: string, below: number): void {
      sql.run(
        `INSERT INTO owed_stops (task_id, machine_id, below) VALUES (?, ?, ?)
         ON CONFLICT (task_id, machine_id) DO UPDATE SET below = max(below, excluded.below)`,
        taskId,
        machineId,
        below,
      );
    },
    /** The stops the machine is still owed. */
    owedStops(machineId: string): { taskId: string; below: number }[] {
      return sql
        .all<{ task_id: string; below: number }>(
          "SELECT task_id, below FROM owed_stops WHERE machine_id = ? ORDER BY task_id",
          machineId,
        )
        .map((r) => ({ taskId: r.task_id, below: r.below }));
    },
    /** The machine keeps the task's count at `below` or more: the stops it was owed at or under it are told. */
    dropOwedStops(taskId: string, machineId: string, below: number): void {
      sql.run("DELETE FROM owed_stops WHERE task_id = ? AND machine_id = ? AND below <= ?", taskId, machineId, below);
    },
    /** Grants given before `before`, over by the wall clock. */
    grantsBefore(before: string): StartGrantRecord[] {
      return sql
        .all<{ task_id: string; machine_id: string; machine_name: string; fence: number; granted_at: string }>(
          "SELECT task_id, machine_id, machine_name, fence, granted_at FROM start_grants WHERE granted_at < ?",
          before,
        )
        .map((r) => ({
          taskId: r.task_id,
          machineId: r.machine_id,
          machineName: r.machine_name,
          fence: r.fence,
          grantedAt: r.granted_at,
        }));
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
