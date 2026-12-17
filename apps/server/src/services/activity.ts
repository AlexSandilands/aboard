import {
  type ACTIVITY_READ_OPERATION,
  linkBranches,
  taskNumberValue,
  type ActivityReport,
  type TaskLink,
} from "@repo/contracts";
import type { z } from "zod";
import { toLink } from "../db/repos/links.ts";
import type { UsageRow } from "../db/repos/sessionUsage.ts";
import { SAIL_BRANCH_PREFIX } from "../sail/worktrees.ts";
import type { Core } from "./core.ts";

// The board's side of activity reports (docs/features/stats.md#commits, token-usage.md#on-a-connected-machine): what
// `activity.read` is sent for a machine and project, and what it brought back, stored. The schedule that sends it is
// integrations/fleet/activityReports.ts.

/** The newest runs of a project whose Sail branches are named to the machine. */
const RUNS_READ = 2000;

/** What a read of a machine's activity is sent: from where the last one stopped. */
export type ActivityArgs = z.output<typeof ACTIVITY_READ_OPERATION.args>;

export interface ActivityService {
  /**
   * The arguments of a read of the machine's activity in the project: from where the last one stopped. Held to the
   * operation's bounds, so a project with a branch name too long or more links than it takes is still read: the
   * branch is left out, and only the newest links' sessions and threads are asked about.
   */
  readArgs(machineId: string, projectId: string): ActivityArgs;
  /** When this board last stored a read of the machine's activity in the project; null before any. */
  lastStored(machineId: string, projectId: string): string | null;
  /**
   * Stores a read, held to what it was asked (`asked`, the `readArgs` it was sent), as a machine may not be its
   * owner's: usage only of the sessions and threads asked about (and a thread's sessions that nothing places on another
   * machine), a commit's task from the branch it was made on, and an amend's old commit dropped only when this machine
   * stored it. Each session's and thread's usage goes in place of what the machine sent of it before, and then where it
   * stopped, so a read that fails to store is sent again from the same place. Stores nothing, and answers false, when
   * where it stopped is no longer the `since` it was asked from (a restore cleared it, or another read stored first):
   * a read from an old place would write it back, and the next read asks from the right one.
   */
  store(machineId: string, projectId: string, report: ActivityReport, asked: ActivityArgs): boolean;
}

/** The limits of the operation's arguments (contracts `activity.ts`), so a large project's read still parses. */
const MAX_BRANCH = 250;
const MAX_LINKS = 5000;
const MAX_SESSION_ID = 200;
const MAX_CWD = 4096;

/** A session as rows are matched: session ids compare ignoring case (a runner lowercases them). */
const sessionKey = (harness: string, sessionId: string) => `${harness}:${sessionId.toLowerCase()}`;
const readKey = (harness: string, sessionId: string, taskId: string) => `${sessionKey(harness, sessionId)}:${taskId}`;

export function createActivityService(core: Core): ActivityService {
  const { repos } = core;

  /** Every branch the board knows a task of the project by: its links', the one it carried on, Sail's runs'. */
  const branchesOf = (projectId: string, links: ReadonlyMap<string, TaskLink[]>): Record<string, string> => {
    // No prototype, so a branch named `constructor` or `__proto__` is a name like any other.
    const branches: Record<string, string> = Object.create(null) as Record<string, string>;
    const tasks = repos.tasks.getMany(repos.tasks.idsForProject(projectId)).filter((t) => !t.deletedAt);
    // A name longer than the operation takes would fail the whole read, commits and usage too: it is left out.
    const add = (name: string, taskId: string) => {
      if (name.length > 0 && name.length <= MAX_BRANCH && !Object.hasOwn(branches, name)) branches[name] = taskId;
    };
    for (const task of tasks) {
      const found = linkBranches(links.get(task.id) ?? [], { working: task.workingBranch });
      for (const b of found) add(b.name, task.id);
    }
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const run of repos.sailRuns.forProject(projectId, RUNS_READ)) {
      const task = run.taskId ? byId.get(run.taskId) : undefined;
      // A run's worktree is on a branch of its own (sail/worktrees.ts createWorktree).
      if (!task || !run.worktreePath) continue;
      add(`${SAIL_BRANCH_PREFIX}${taskNumberValue(task)}-${run.id.slice(0, 8)}`, task.id);
    }
    return branches;
  };

  return {
    readArgs(machineId, projectId) {
      const instanceId = repos.fleet.get(machineId)?.instanceId ?? null;
      const ids = repos.tasks.idsForProject(projectId);
      const links = new Map<string, TaskLink[]>();
      for (const row of repos.links.forTasks(ids)) {
        const link = toLink(row);
        links.set(row.task_id, [...(links.get(row.task_id) ?? []), link]);
      }
      const live = new Set(
        repos.tasks
          .getMany(ids)
          .filter((t) => !t.deletedAt)
          .map((t) => t.id),
      );
      // Newest first, so past the operation's limit it is the oldest links, long finished, that go unasked.
      const onMachine = [...links.entries()]
        .filter(([taskId]) => live.has(taskId))
        .flatMap(([, list]) => list)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return {
        since: repos.activity.readTo(machineId, projectId)?.readTo ?? null,
        branches: branchesOf(projectId, links),
        sessions: onMachine
          .flatMap((link) =>
            link.kind === "agent_session" &&
            link.ref.machine?.id === instanceId &&
            link.ref.sessionId.length <= MAX_SESSION_ID
              ? [
                  {
                    harness: link.ref.harness,
                    sessionId: link.ref.sessionId,
                    cwd: link.ref.cwd && link.ref.cwd.length <= MAX_CWD ? link.ref.cwd : null,
                    taskId: link.taskId,
                  },
                ]
              : [],
          )
          .slice(0, MAX_LINKS),
        threads: onMachine
          .flatMap((link) =>
            link.kind === "t3_thread" &&
            link.ref.machine?.id === instanceId &&
            link.ref.threadId.length <= MAX_SESSION_ID
              ? [{ threadId: link.ref.threadId, taskId: link.taskId }]
              : [],
          )
          .slice(0, MAX_LINKS),
      };
    },

    lastStored(machineId, projectId) {
      return repos.activity.readTo(machineId, projectId)?.storedAt ?? null;
    },

    store(machineId, projectId, report, asked) {
      const instanceId = repos.fleet.get(machineId)?.instanceId ?? null;
      // The runner reports a session's id lowercased, as it stores its rows, while a link keeps the id as it was
      // written: every match here ignores case, or a session linked with capitals would never count.
      const askedReads = new Set([
        ...asked.sessions.map((x) => readKey(x.harness, x.sessionId, x.taskId)),
        ...asked.threads.map((x) => readKey("t3", x.threadId, x.taskId)),
      ]);
      // A thread's sessions are the machine's word: one the board places elsewhere (linked on another machine, or with
      // none, or another machine's Sail run's) isn't its to replace.
      const behind = report.usage.flatMap((read) => (read.harness === "t3" ? read.behind : []));
      const elsewhere = repos.activity.sessionsElsewhere(
        behind.map((b) => b.sessionId),
        machineId,
        instanceId,
      );
      return core.write((fx) => {
        if ((repos.activity.readTo(machineId, projectId)?.readTo ?? null) !== asked.since) return false;
        repos.activity.addCommits(
          machineId,
          projectId,
          // The task a commit counts for is the one the board named its branch for, never the machine's say.
          report.commits.map((c) => ({
            ...c,
            taskId: Object.hasOwn(asked.branches, c.branch) ? asked.branches[c.branch]! : null,
          })),
        );
        const byTask = new Map<string, Array<UsageRow & { ofTask: boolean }>>();
        for (const read of report.usage) {
          // Only what was asked about; a task gone since the read was asked for keeps nothing.
          if (!askedReads.has(readKey(read.harness, read.sessionId, read.taskId))) continue;
          if (!repos.tasks.getAny(read.taskId)) continue;
          const sessions =
            read.harness === "t3" ? read.behind.filter((b) => !elsewhere.has(b.sessionId.toLowerCase())) : [];
          const own = new Set([read, ...sessions].map((x) => sessionKey(x.harness, x.sessionId)));
          const rows = read.rows
            .filter((row) => own.has(sessionKey(row.harness, row.sessionId)))
            .map((row) => ({
              ...row,
              // Counted under the task through its link, as a session read here is.
              taskId: null,
              ofTask: false,
            }));
          byTask.set(read.taskId, [...(byTask.get(read.taskId) ?? []), ...rows]);
          if (read.harness === "t3") repos.sessionUsage.setThreadSessions(read.sessionId, sessions);
        }
        for (const [taskId, rows] of byTask) {
          repos.sessionUsage.replaceFromMachine(machineId, taskId, rows);
          fx.task(taskId);
        }
        repos.activity.setReadTo(machineId, projectId, report.readTo, core.now().toISOString());
        return true;
      });
    },
  };
}
