import {
  AUTOPILOT_ACTIVE_STATUSES,
  agentAtWorkOn,
  isRunningSession,
  taskLabel,
  type KeptWorktree,
  type LogPosition,
  type ReleaseQuery,
  type TaskCodeState,
} from "@repo/contracts";
import {
  canonicalPath,
  defaultBranchOf,
  isInside,
  removeWorktree,
  AUTOPILOT_BRANCH_PREFIX,
} from "../../autopilot/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { taskCodeState } from "../codeState.ts";
import { messageOf, type Logger } from "../util.ts";
import type { MachineJobs } from "./jobs.ts";
import { SESSION_BRANCH_PREFIX } from "./runnerInteractive.ts";

// A runner giving a task back to its board (docs/features/remote-machines.md#handing-a-finished-task-back). A plain
// release logs the task's last state and drops the copy. A board handing a finished task back by itself asks only
// while nothing works on the task here (`ifIdle`), and has the task's worktrees cleaned up first: those that hold
// nothing to lose go, with their branches; the rest are kept and named in the `released` entry.

/** How many of a task's runs are looked at for a worktree: far more than one task ever has. */
const RUNS_LOOKED_AT = 500;

export interface RunnerRelease {
  release(taskId: string, query: ReleaseQuery): Promise<LogPosition>;
  /** What a task held here has that origin doesn't, for the board before it moves the task elsewhere (#234). */
  codeState(taskId: string): Promise<TaskCodeState>;
}

export function createRunnerRelease(deps: {
  services: () => Services;
  jobs: Pick<MachineJobs, "runningFor">;
  runGit: RunGit;
  /** Where this machine makes worktrees: only folders under it are ever removed. */
  worktreesDir: string;
  log?: Logger;
}): RunnerRelease {
  const log = deps.log ?? console;

  /** What works on the task here, said as the reason the board can't have it yet; null when nothing does. */
  const busy = (s: Services, taskId: string): string | null => {
    const task = s.tasks.summary(taskId);
    const machine = s.settings.get().machineName;
    if (deps.jobs.runningFor(taskId)) return `${machine} is still running a job for ${taskLabel(task)}`;
    const run = s.autopilot
      .runsForTask(taskId, RUNS_LOOKED_AT)
      .find((r) => !r.dryRun && AUTOPILOT_ACTIVE_STATUSES.includes(r.status));
    if (run) return `An Autopilot run for ${taskLabel(task)} is ${run.status} on ${machine}`;
    if (agentAtWorkOn(task)) return `An agent is still at work on ${taskLabel(task)} on ${machine}`;
    return null;
  };

  /** The worktrees this machine made for the task: its runs' and its sessions', under the worktrees folder only. */
  const worktreesOf = (s: Services, taskId: string, includeRunning = false): string[] => {
    const root = canonicalPath(deps.worktreesDir);
    const paths = new Set<string>();
    for (const run of s.autopilot.runsForTask(taskId, RUNS_LOOKED_AT)) {
      if (run.worktreePath) paths.add(run.worktreePath);
    }
    for (const link of s.tasks.summary(taskId).links) {
      // A session whose process is still alive (idle at its prompt, waiting for the user) keeps its folder, and so
      // does one linked too recently for its status to have been read.
      if (
        link.kind === "agent_session" &&
        (includeRunning || (link.snapshot && !isRunningSession(link.snapshot.status)))
      ) {
        paths.add(link.ref.cwd);
      }
    }
    // Never a project's own checkout, nor anything else the user keeps: only what this machine made for runs.
    return [...paths].filter((path) => {
      const real = canonicalPath(path);
      return real !== root && isInside(real, root);
    });
  };

  /** Whether the worktree's tip is one of the merged PRs' heads, or behind one: its work is in what merged. */
  const inMerged = async (path: string, mergedHeads: readonly string[]): Promise<boolean> => {
    if (mergedHeads.length === 0) return false;
    const tip = await deps.runGit(["rev-parse", "HEAD"], path);
    if (tip.code !== 0) return false;
    for (const head of mergedHeads) {
      const behind = await deps.runGit(["merge-base", "--is-ancestor", tip.stdout.trim(), head], path);
      if (behind.code === 0) return true;
    }
    return false;
  };

  /** Removes the task's worktrees that hold nothing to lose; returns the ones kept. */
  const cleanUp = async (paths: readonly string[], mergedHeads: readonly string[]): Promise<KeptWorktree[]> => {
    const kept: KeptWorktree[] = [];
    for (const path of paths) {
      try {
        const merged = await inMerged(path, mergedHeads);
        const outcome = await removeWorktree(deps.runGit, path, {
          // Commits on no branch of `origin` are kept, unless they are what a merged PR ended at.
          onlyEmpty: !merged,
          mergedBranch: merged,
          branchPrefixes: [AUTOPILOT_BRANCH_PREFIX, SESSION_BRANCH_PREFIX],
        });
        if (outcome === "dirty") kept.push({ path, why: "dirty" });
        else if (outcome === "has commits") kept.push({ path, why: "unpushed" });
      } catch (error) {
        // Not a worktree git can read (moved, or its checkout gone): left where it is, and said nothing of.
        log.warn(`[machines] couldn't remove the worktree ${path}: ${messageOf(error)}`);
      }
    }
    return kept;
  };

  return {
    async release(taskId, query) {
      const s = deps.services();
      const copies = s.workingCopies;
      if (copies.role(taskId) !== "held") return copies.release(taskId);
      if (query.ifIdle) {
        const reason = busy(s, taskId);
        if (reason) throw new AppError("CONFLICT", `${reason}; it comes back once that ends`);
      }
      if (!query.handBack) return copies.release(taskId);
      // The board read the task as finished, maybe from a copy older than what happened here since (reopened).
      const task = s.tasks.summary(taskId);
      if (task.status !== "done" && task.archivedAt === null) {
        throw new AppError("CONFLICT", `${taskLabel(task)} isn't finished on ${s.settings.get().machineName}`);
      }
      // Read before the release, which may drop the task's rows here (and its runs and links with them).
      const kept = await cleanUp(worktreesOf(s, taskId), query.mergedHeads?.split(",") ?? []);
      // Something may have started while git worked: the task stays, and the board tries again later.
      if (query.ifIdle) {
        const reason = busy(s, taskId);
        if (reason) throw new AppError("CONFLICT", `${reason}; it comes back once that ends`);
      }
      return copies.release(taskId, { reason: query.handBack, kept });
    },

    async codeState(taskId) {
      const s = deps.services();
      if (s.workingCopies.role(taskId) !== "held") {
        throw new AppError("NOT_FOUND", `${s.settings.get().machineName} doesn't hold this task`);
      }
      const task = s.tasks.summary(taskId);
      const root = s.projects.get(task.projectId).workspaceRoot;
      const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
      return taskCodeState({ task, root, defaultBranch, runGit: deps.runGit, worktrees: worktreesOf(s, taskId, true) });
    },
  };
}
