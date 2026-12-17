import type { ActivityCommit } from "@repo/contracts";
import type { Sql } from "./sql.ts";

/** A commit as Stats counts it: one patch in one project, at the first time it was made. */
export interface CountedPatch {
  projectId: string;
  patchId: string;
  /** The earliest author time among the commits with the patch, ISO. */
  at: string;
}

/** Typed access to machine_commits and activity_watermarks (docs/features/stats.md#commits). */
export function createActivityRepo(sql: Sql) {
  return {
    /**
     * Stores what a machine said was made in a project. A commit already stored (the same hash, said by another machine
     * or an earlier read) keeps its row; one an amend replaced goes.
     */
    addCommits(machineId: string, projectId: string, commits: readonly ActivityCommit[]): void {
      for (const c of commits) {
        sql.run(
          `INSERT OR IGNORE INTO machine_commits (project_id, hash, patch_id, authored_at, machine_id, task_id, branch, subject)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          projectId,
          c.hash,
          c.patchId,
          c.authoredAt,
          machineId,
          c.taskId,
          c.branch,
          c.subject,
        );
      }
      // Only a commit this machine stored: an amend on one machine never takes away another's.
      for (const c of commits) {
        if (c.replaces) {
          sql.run(
            "DELETE FROM machine_commits WHERE project_id = ? AND hash = ? AND machine_id = ?",
            projectId,
            c.replaces,
            machineId,
          );
        }
      }
    },
    /**
     * Which of these sessions the board places on another machine than this one (`machineId`, known by `instanceId` in
     * links): a task's link to it names another machine or none, or a Sail run on another machine made it. Ids compare
     * ignoring case, and come back lowercased.
     */
    sessionsElsewhere(sessionIds: readonly string[], machineId: string, instanceId: string | null): Set<string> {
      if (sessionIds.length === 0) return new Set();
      const rows = sql.all<{ s: string }>(
        `SELECT lower(json_extract(ref_json, '$.sessionId')) AS s FROM task_links
         WHERE kind = 'agent_session'
           AND lower(json_extract(ref_json, '$.sessionId')) IN (SELECT lower(value) FROM json_each(?))
           AND COALESCE(json_extract(ref_json, '$.machine.id'), '') IS NOT ?
         UNION
         SELECT lower(session_id) AS s FROM sail_runs
         WHERE lower(session_id) IN (SELECT lower(value) FROM json_each(?))
           AND COALESCE(machine_id, sent_to_id, ran_on_id) IS NOT NULL AND COALESCE(machine_id, sent_to_id, ran_on_id) <> ?`,
        JSON.stringify(sessionIds),
        instanceId ?? "",
        JSON.stringify(sessionIds),
        machineId,
      );
      return new Set(rows.map((r) => r.s));
    },
    /**
     * Each patch made in these projects, once per project, at its earliest author time. A patch first made before
     * `from` is left out, so a rebase or a pick of it later doesn't count it again.
     */
    patches(projectIds: readonly string[] | null, from: string): CountedPatch[] {
      const scope = projectIds ? `WHERE project_id IN (${projectIds.map(() => "?").join(", ") || "NULL"})` : "";
      // Author times carry their own offset: compared as instants, not as text.
      return sql
        .all<{ project_id: string; patch_id: string; at: string }>(
          `SELECT project_id, patch_id, min(authored_at) AS at FROM (
             SELECT project_id, patch_id, strftime('%Y-%m-%dT%H:%M:%SZ', authored_at) AS authored_at FROM machine_commits ${scope}
           ) GROUP BY project_id, patch_id HAVING min(authored_at) >= strftime('%Y-%m-%dT%H:%M:%SZ', ?)`,
          ...(projectIds ?? []),
          from,
        )
        .map((r) => ({ projectId: r.project_id, patchId: r.patch_id, at: r.at }));
    },
    /** Where the last read of the machine's activity in the project stopped (its own clock); null before any. */
    readTo(machineId: string, projectId: string): { readTo: string; storedAt: string } | null {
      const row = sql.get<{ read_to: string; stored_at: string }>(
        "SELECT read_to, stored_at FROM activity_watermarks WHERE machine_id = ? AND project_id = ?",
        machineId,
        projectId,
      );
      return row ? { readTo: row.read_to, storedAt: row.stored_at } : null;
    },
    setReadTo(machineId: string, projectId: string, readTo: string, storedAt: string): void {
      sql.run(
        `INSERT INTO activity_watermarks (machine_id, project_id, read_to, stored_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET read_to = excluded.read_to, stored_at = excluded.stored_at`,
        machineId,
        projectId,
        readTo,
        storedAt,
      );
    },
  };
}
