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

export interface ActivityService {
  /** The arguments of a read of the machine's activity in the project: from where the last one stopped. */
  readArgs(machineId: string, projectId: string): z.input<typeof ACTIVITY_READ_OPERATION.args>;
  /** When this board last stored a read of the machine's activity in the project; null before any. */
  lastStored(machineId: string, projectId: string): string | null;
  /**
   * Stores a read: its commits, each session's and thread's usage in place of what the machine sent of it before, and
   * then where it stopped, so a read that fails to store is sent again from the same place.
   */
  store(machineId: string, projectId: string, report: ActivityReport): void;
}

export function createActivityService(core: Core): ActivityService {
  const { repos } = core;

  /** Every branch the board knows a task of the project by: its links', the one it carried on, Sail's runs'. */
  const branchesOf = (projectId: string, links: ReadonlyMap<string, TaskLink[]>): Record<string, string> => {
    const branches: Record<string, string> = {};
    const tasks = repos.tasks.getMany(repos.tasks.idsForProject(projectId)).filter((t) => !t.deletedAt);
    for (const task of tasks) {
      const found = linkBranches(links.get(task.id) ?? [], { working: task.workingBranch });
      for (const b of found) branches[b.name] ??= task.id;
    }
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const run of repos.sailRuns.forProject(projectId, RUNS_READ)) {
      const task = run.taskId ? byId.get(run.taskId) : undefined;
      // A run's worktree is on a branch of its own (sail/worktrees.ts createWorktree).
      if (!task || !run.worktreePath) continue;
      branches[`${SAIL_BRANCH_PREFIX}${taskNumberValue(task)}-${run.id.slice(0, 8)}`] ??= task.id;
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
      const onMachine = [...links.entries()].filter(([taskId]) => live.has(taskId)).flatMap(([, list]) => list);
      return {
        since: repos.activity.readTo(machineId, projectId)?.readTo ?? null,
        branches: branchesOf(projectId, links),
        sessions: onMachine.flatMap((link) =>
          link.kind === "agent_session" && link.ref.machine?.id === instanceId
            ? [{ harness: link.ref.harness, sessionId: link.ref.sessionId, cwd: link.ref.cwd, taskId: link.taskId }]
            : [],
        ),
        threads: onMachine.flatMap((link) =>
          link.kind === "t3_thread" && link.ref.machine?.id === instanceId
            ? [{ threadId: link.ref.threadId, taskId: link.taskId }]
            : [],
        ),
      };
    },

    lastStored(machineId, projectId) {
      return repos.activity.readTo(machineId, projectId)?.storedAt ?? null;
    },

    store(machineId, projectId, report) {
      core.write((fx) => {
        repos.activity.addCommits(machineId, projectId, report.commits);
        const byTask = new Map<string, Array<UsageRow & { ofTask: boolean }>>();
        for (const read of report.usage) {
          // A task gone since the read was asked for keeps nothing.
          if (!repos.tasks.getAny(read.taskId)) continue;
          const rows = read.rows.map((row) => ({
            ...row,
            // Counted under the task through its link, as a session read here is.
            taskId: null,
            ofTask: false,
          }));
          byTask.set(read.taskId, [...(byTask.get(read.taskId) ?? []), ...rows]);
          if (read.harness === "t3") repos.sessionUsage.setThreadSessions(read.sessionId, read.behind);
        }
        for (const [taskId, rows] of byTask) {
          repos.sessionUsage.replaceFromMachine(machineId, taskId, rows);
          fx.task(taskId);
        }
        repos.activity.setReadTo(machineId, projectId, report.readTo, core.now().toISOString());
      });
    },
  };
}
