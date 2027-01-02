import type {
  AgentSessionRef,
  AgentSessionSnapshot,
  IssueRef,
  IssueSnapshot,
  LinkKind,
  PrChanges,
  PrRef,
  PrSnapshot,
  T3ThreadRef,
  T3ThreadSnapshot,
  TaskLink,
  TicketRef,
} from "@repo/contracts";
import { parseJson } from "../database.ts";
import { jsonList, type Sql } from "./sql.ts";

export interface LinkRow {
  id: string;
  task_id: string;
  kind: LinkKind;
  url: string;
  label: string | null;
  ref_json: string | null;
  snapshot_json: string | null;
  synced_at: string | null;
  created_at: string;
  /** 1 on a link the board added by itself (a key in the title) rather than on request. */
  auto: number;
}

/** Maps a task_links row to the contract's discriminated TaskLink. */
export function toLink(r: LinkRow): TaskLink {
  const base = {
    id: r.id,
    taskId: r.task_id,
    url: r.url,
    label: r.label,
    syncedAt: r.synced_at,
    createdAt: r.created_at,
  };
  switch (r.kind) {
    case "pr":
      return {
        ...base,
        kind: "pr",
        ref: parseJson<PrRef>(r.ref_json),
        snapshot: parseJson<PrSnapshot>(r.snapshot_json),
      };
    case "ticket":
      return { ...base, kind: "ticket", ref: parseJson<TicketRef>(r.ref_json) ?? { system: "", key: r.url } };
    case "t3_thread": {
      // The role and the planning mark are stored beside the ref, not in it: agents write refs. So is `titled`: the label
      // is the title.
      const {
        role,
        planning,
        titled: _titled,
        ...ref
      } = parseJson<T3ThreadRef & { role?: "followup"; planning?: boolean; titled?: boolean }>(r.ref_json) ?? {
        environmentId: "",
        threadId: "",
      };
      return {
        ...base,
        kind: "t3_thread",
        ref,
        snapshot: parseJson<T3ThreadSnapshot>(r.snapshot_json),
        ...(role === "followup" ? { role } : {}),
        ...(planning ? { planning } : {}),
      };
    }
    case "issue":
      return {
        ...base,
        kind: "issue",
        ref: parseJson<IssueRef>(r.ref_json) ?? { host: "", repo: "", number: 0 },
        snapshot: parseJson<IssueSnapshot>(r.snapshot_json),
      };
    case "agent_session": {
      // The window a board-started session opened in is stored beside the ref, not in it: agents write refs.
      const { window, ...ref } = parseJson<AgentSessionRef & { window?: string }>(r.ref_json) ?? {
        harness: "claude-code",
        sessionId: "",
        cwd: "",
      };
      return {
        ...base,
        kind: "agent_session",
        ref,
        snapshot: parseJson<AgentSessionSnapshot>(r.snapshot_json),
        ...(window ? { window } : {}),
      };
    }
    case "url":
      return { ...base, kind: "url" };
  }
}

/** Typed access to task_links. */
export function createLinksRepo(sql: Sql) {
  return {
    row(id: string): LinkRow | null {
      return sql.get<LinkRow>("SELECT * FROM task_links WHERE id = ?", id) ?? null;
    },
    find(taskId: string, kind: LinkKind, url: string): LinkRow | null {
      return (
        sql.get<LinkRow>("SELECT * FROM task_links WHERE task_id = ? AND kind = ? AND url = ?", taskId, kind, url) ??
        null
      );
    },
    /** In the order they were added: rowid breaks a tie in created_at (one call adds several links), a random id can't. */
    forTasks(taskIds: readonly string[]): LinkRow[] {
      return sql.all<LinkRow>(
        "SELECT * FROM task_links WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid",
        jsonList(taskIds),
      );
    },
    /** Links of a kind whose task is not archived. */
    byKindActive(kind: LinkKind): LinkRow[] {
      return sql.all<LinkRow>(
        `SELECT l.* FROM task_links l JOIN tasks t ON t.id = l.task_id
         WHERE l.kind = ? AND t.archived_at IS NULL AND t.deleted_at IS NULL ORDER BY l.created_at, l.rowid`,
        kind,
      );
    },
    /**
     * The session and thread links of the tasks that are on a machine, with which one; archived tasks aside. CROSS JOIN
     * keeps SQLite to this order: left to choose it reads every link there is, and few tasks are on a machine.
     */
    agentsOnMachines(): Array<LinkRow & { machine_id: string }> {
      return sql.all<LinkRow & { machine_id: string }>(
        `SELECT l.*, h.machine_id FROM task_holds h CROSS JOIN tasks t ON t.id = h.task_id
         CROSS JOIN task_links l ON l.task_id = h.task_id
         WHERE l.kind IN ('agent_session', 't3_thread') AND t.archived_at IS NULL AND t.deleted_at IS NULL
         ORDER BY l.created_at, l.rowid`,
      );
    },
    /**
     * The session and thread links that name the machine and are read there whoever holds their task: those of epics and
     * of Backlog and Planned tasks, whose planning sessions run where the user started them. Of another open task, one
     * never read yet: it was planned and started before its chat was read. Of any other, an archived one too, only
     * while the last word is not a quiet one: read once more, it isn't left saying that an agent works.
     */
    namingMachine(instanceId: string): LinkRow[] {
      return sql.all<LinkRow>(
        `SELECT l.* FROM tasks t CROSS JOIN task_links l ON l.task_id = t.id
         WHERE t.deleted_at IS NULL AND l.kind IN ('agent_session', 't3_thread')
           AND json_extract(l.ref_json, '$.machine.id') = ?
           AND ((t.archived_at IS NULL AND (t.kind = 'epic' OR t.status IN ('backlog', 'planned')
               OR (t.status <> 'done' AND l.snapshot_json IS NULL)))
             OR json_extract(l.snapshot_json, '$.status')
               IN ('working', 'waiting', 'input', 'approval', 'busy', 'running'))
         ORDER BY l.created_at, l.rowid`,
        instanceId,
      );
    },
    /** The machines (their installs) any session or thread link names. */
    machinesNamed(): string[] {
      return sql
        .all<{ id: string | null }>(
          `SELECT DISTINCT json_extract(ref_json, '$.machine.id') AS id FROM task_links
           WHERE kind IN ('agent_session', 't3_thread')`,
        )
        .flatMap(({ id }) => (id === null ? [] : [id]));
    },
    /** Session and thread links nothing was ever read of, those of archived tasks too. */
    unreadAgents(): LinkRow[] {
      return sql.all<LinkRow>(
        `SELECT l.* FROM task_links l JOIN tasks t ON t.id = l.task_id
         WHERE l.kind IN ('agent_session', 't3_thread') AND l.snapshot_json IS NULL AND t.deleted_at IS NULL
         ORDER BY l.created_at, l.rowid`,
      );
    },
    /** The PRs the project's tasks work on that may still be open. A manual task's is the user's to look at, not its work. */
    openTaskPrs(projectId: string): Array<{ host: string; repo: string; number: number }> {
      return sql.all<{ host: string; repo: string; number: number }>(
        `SELECT DISTINCT json_extract(l.ref_json, '$.host') AS host, lower(json_extract(l.ref_json, '$.repo')) AS repo,
                json_extract(l.ref_json, '$.number') AS number
         FROM task_links l JOIN tasks t ON t.id = l.task_id
         WHERE t.project_id = ? AND t.manual = 0 AND t.archived_at IS NULL AND t.deleted_at IS NULL
           AND l.kind = 'pr' AND l.ref_json IS NOT NULL
           AND COALESCE(json_extract(l.snapshot_json, '$.state'), 'open') NOT IN ('merged', 'closed')
         ORDER BY host, repo, number`,
        projectId,
      );
    },
    /** Every thread link to one T3 thread (a bulk planning session links it from each of its tasks), oldest first. */
    byThread(environmentId: string, threadId: string): LinkRow[] {
      return sql.all<LinkRow>(
        `SELECT l.* FROM task_links l JOIN tasks t ON t.id = l.task_id
         WHERE l.kind = 't3_thread' AND t.archived_at IS NULL AND t.deleted_at IS NULL
           AND json_extract(l.ref_json, '$.environmentId') = ? AND json_extract(l.ref_json, '$.threadId') = ?
         ORDER BY l.created_at, l.rowid`,
        environmentId,
        threadId,
      );
    },
    insert(r: LinkRow): void {
      sql.insert("task_links", { ...r });
    },
    /** Gives a link another id, keeping what a poller read of it: the id a machine holding the task knows it by. */
    reId(id: string, newId: string): void {
      sql.run("UPDATE task_links SET id = ? WHERE id = ?", newId, id);
    },
    /** Sets what a holder of the task may change on a link, leaving its poller's snapshot alone. */
    setCopied(id: string, label: string | null, refJson: string | null, auto: boolean, createdAt: string): void {
      sql.run(
        "UPDATE task_links SET label = ?, ref_json = ?, auto = ?, created_at = ? WHERE id = ?",
        label,
        refJson,
        auto ? 1 : 0,
        createdAt,
        id,
      );
    },
    setRef(id: string, refJson: string): void {
      sql.run("UPDATE task_links SET ref_json = ? WHERE id = ?", refJson, id);
    },
    setAuto(id: string, auto: boolean): void {
      sql.run("UPDATE task_links SET auto = ? WHERE id = ?", auto ? 1 : 0, id);
    },
    setCreatedAt(id: string, createdAt: string): void {
      sql.run("UPDATE task_links SET created_at = ? WHERE id = ?", createdAt, id);
    },
    setLabel(id: string, label: string | null): void {
      sql.run("UPDATE task_links SET label = ? WHERE id = ?", label, id);
    },
    setSnapshot(id: string, snapshotJson: string | null, syncedAt: string | null): void {
      sql.run("UPDATE task_links SET snapshot_json = ?, synced_at = ? WHERE id = ?", snapshotJson, syncedAt, id);
    },
    setPrChanges(id: string, changes: PrChanges): void {
      sql.run("UPDATE task_links SET pr_changes_json = ? WHERE id = ?", JSON.stringify(changes), id);
    },
    /** When each PR fact began, per link id; links with none recorded are left out. */
    prChanges(ids: readonly string[]): Map<string, PrChanges> {
      const rows = sql.all<{ id: string; pr_changes_json: string | null }>(
        "SELECT id, pr_changes_json FROM task_links WHERE id IN (SELECT value FROM json_each(?)) AND pr_changes_json IS NOT NULL",
        jsonList(ids),
      );
      return new Map(rows.map((r) => [r.id, JSON.parse(r.pr_changes_json!) as PrChanges]));
    },
    /**
     * PR links whose merge the board saw at or after `from` and before `to`, with the task and its project, and when
     * the link was added (`openedAt`: the nearest the board has to when the PR was opened).
     */
    prsMergedBetween(
      from: string,
      to: string,
    ): { url: string; linkId: string; taskId: string; projectId: string; at: string; openedAt: string }[] {
      return sql
        .all<{
          url: string;
          link_id: string;
          task_id: string;
          project_id: string;
          at: string;
          opened_at: string;
        }>(
          `SELECT l.url, l.id AS link_id, l.task_id, t.project_id, l.created_at AS opened_at,
                  json_extract(l.pr_changes_json, '$.merged') AS at
           FROM task_links l JOIN tasks t ON t.id = l.task_id
           WHERE l.kind = 'pr' AND l.pr_changes_json IS NOT NULL AND t.deleted_at IS NULL
             AND json_extract(l.pr_changes_json, '$.merged') >= ? AND json_extract(l.pr_changes_json, '$.merged') < ?
           ORDER BY at, l.id`,
          from,
          to,
        )
        .map((r) => ({
          url: r.url,
          linkId: r.link_id,
          taskId: r.task_id,
          projectId: r.project_id,
          at: r.at,
          openedAt: r.opened_at,
        }));
    },
    /**
     * Agent sessions and T3 threads first linked to a task in the window, with the task's project and what ran them:
     * the session's harness, or `t3_thread`. One linked again later, or to other tasks, counts only where it was
     * first linked.
     */
    sessionsStartedBetween(from: string, to: string): { projectId: string; at: string; harness: string }[] {
      return sql
        .all<{ project_id: string; at: string; harness: string }>(
          `SELECT project_id, at, harness FROM (
             SELECT t.project_id, l.created_at AS at,
                    CASE l.kind WHEN 'agent_session' THEN COALESCE(json_extract(l.ref_json, '$.harness'), 'claude-code')
                                ELSE 't3_thread' END AS harness,
                    ROW_NUMBER() OVER (
                      PARTITION BY l.kind, COALESCE(json_extract(l.ref_json, '$.sessionId'), json_extract(l.ref_json, '$.threadId'), l.id)
                      ORDER BY l.created_at, l.id
                    ) AS n
             FROM task_links l JOIN tasks t ON t.id = l.task_id WHERE l.kind IN ('agent_session', 't3_thread') AND t.deleted_at IS NULL
           ) WHERE n = 1 AND at >= ? AND at < ? ORDER BY at`,
          from,
          to,
        )
        .map((r) => ({ projectId: r.project_id, at: r.at, harness: r.harness }));
    },
    delete(id: string): void {
      sql.run("DELETE FROM task_links WHERE id = ?", id);
    },
  };
}
