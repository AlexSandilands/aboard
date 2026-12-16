import { randomUUID } from "node:crypto";
import {
  SAIL_ACTIVE_STATUSES,
  agentAtWorkOn,
  isRunningSession,
  taskLabel,
  type CarriedTask,
  type CleanTaskRequest,
  type CodeStateRequest,
  type CleanedTask,
  type GaveUp,
  type KeptWorktree,
  type LogPosition,
  type ReleaseQuery,
  type TaskCodeState,
  type TaskSummary,
} from "@repo/contracts";
import {
  canonicalPath,
  defaultBranchOf,
  mergedHeadsOf,
  isInside,
  removeWorktree,
  tipInMerged,
  SAIL_BRANCH_PREFIXES,
} from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { taskCodeState } from "../codeState.ts";
import type { TaskStopper } from "../stopTask.ts";
import type { ThreadLink } from "../t3.ts";
import { taskBranches } from "../taskBranches.ts";
import { messageOf, type Logger } from "../util.ts";
import type { MachineJobs } from "./jobs.ts";
import { pushLeftovers } from "./leftovers.ts";
import { SESSION_BRANCH_PREFIX } from "./runnerInteractive.ts";

// A runner giving a task back to its board (docs/features/fleet.md#handing-a-finished-task-back). A plain
// release logs the task's last state and drops the copy. A board handing a finished task back by itself asks only
// while nothing works on the task here (`ifIdle`), and has the task's worktrees cleaned up first: those that hold
// nothing to lose go, with their branches; the rest are kept and named in the `released` entry.

/** How many of a task's runs are looked at for a worktree: far more than one task ever has. */
const RUNS_LOOKED_AT = 500;

export interface RunnerRelease {
  release(taskId: string, query: ReleaseQuery): Promise<LogPosition>;
  /**
   * What a task held here has that origin doesn't, for the board before it moves the task elsewhere (#234). With
   * `request`, for a task Cortex sent with it (ADR 0042), also the newest commit on each of its branches
   * (Orchestrate's machine_status). Throws NOT_FOUND for a task neither held here nor sent.
   */
  codeState(taskId: string, request?: CodeStateRequest): Promise<TaskCodeState>;
  /**
   * The board has taken the task away (fleet.md#the-old-machine-gives-up): stops what works on it here, then pushes
   * what wasn't, each to the branch it was on. The copy stays until the release that follows; asked again before that,
   * it answers the same. Throws NOT_FOUND for a task not held here, unless Cortex sent it (`carried`, ADR 0042): there
   * is no copy of it then, and nothing to keep.
   */
  giveUp(taskId: string, carried?: CarriedTask): Promise<GaveUp>;
  /**
   * Cortex is done with the task here (ADR 0042): removes the worktrees this machine made for it that hold nothing to
   * lose, and answers the ones it kept. Refused while something works on the task here.
   */
  clean(request: CleanTaskRequest): Promise<CleanedTask>;
  /** The board keeps the task here after all: work on it may start again. */
  keep(taskId: string): void;
}

export function createRunnerRelease(deps: {
  services: () => Services;
  jobs: Pick<MachineJobs, "runningFor">;
  runGit: RunGit;
  /** Where this machine makes worktrees: only folders under it are ever removed. */
  worktreesDir: string;
  stopper: Pick<TaskStopper, "stop">;
  /** The worktree of a thread in this machine's T3 Code; null for another's, one with none, or when it can't say. */
  threadWorktree: (link: ThreadLink) => Promise<string | null>;
  log?: Logger;
}): RunnerRelease {
  const log = deps.log ?? console;
  /** Give-ups going, so a board that asks again (its answer was lost) waits for the same one. */
  const givingUp = new Map<string, Promise<GaveUp>>();

  /** What works on the task here, said as the reason the board can't have it yet; null when nothing does. */
  const busy = (s: Services, taskId: string): string | null => {
    const task = s.tasks.summary(taskId);
    const machine = s.settings.get().machineName;
    if (deps.jobs.runningFor(taskId)) return `${machine} is still running a job for ${taskLabel(task)}`;
    const run = s.sail
      .runsForTask(taskId, RUNS_LOOKED_AT)
      .find((r) => !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status));
    if (run) return `A Sail run for ${taskLabel(task)} is ${run.status} on ${machine}`;
    if (agentAtWorkOn(task)) return `An agent is still at work on ${taskLabel(task)} on ${machine}`;
    return null;
  };

  /**
   * Refuses to let the task go while this machine's Sail merges its PR (ADR 0034): the board would take it back mid-merge
   * and two writers would finish it. A merge takes seconds, and the board asks again.
   */
  const notMerging = (s: Services, taskId: string): void => {
    const by = s.mergeClaims.holder(taskId);
    if (!by) return;
    const task = s.tasks.summary(taskId);
    throw new AppError(
      "CONFLICT",
      `${s.settings.get().machineName} is merging ${taskLabel(task)}'s pull request (${by}); take it back once that's done`,
    );
  };

  /** The worktrees this machine made for the task: its runs' and its sessions', under the worktrees folder only. */
  const worktreesOf = (
    s: Services,
    task: TaskSummary,
    includeRunning = false,
    more: readonly string[] = [],
  ): string[] => {
    const root = canonicalPath(deps.worktreesDir);
    const paths = new Set<string>(more);
    for (const run of s.sail.runsForTask(task.id, RUNS_LOOKED_AT)) {
      if (run.worktreePath) paths.add(run.worktreePath);
    }
    for (const link of task.links) {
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

  /** Removes the task's worktrees that hold nothing to lose; returns the ones kept. */
  const cleanUp = async (paths: readonly string[], mergedHeads: readonly string[]): Promise<KeptWorktree[]> => {
    const kept: KeptWorktree[] = [];
    for (const path of paths) {
      try {
        const merged = await tipInMerged(deps.runGit, path, "HEAD", mergedHeads);
        const outcome = await removeWorktree(deps.runGit, path, {
          // Commits on no branch of `origin` are kept, unless they are what a merged PR ended at.
          onlyEmpty: !merged,
          mergedBranch: merged,
          branchPrefixes: [...SAIL_BRANCH_PREFIXES, SESSION_BRANCH_PREFIX],
        });
        if (outcome === "dirty") kept.push({ path, why: "dirty" });
        else if (outcome === "has commits") kept.push({ path, why: "unpushed" });
      } catch (error) {
        // Not a worktree git can read (moved, or its checkout gone): left where it is, and said nothing of.
        log.warn(`[fleet] couldn't remove the worktree ${path}: ${messageOf(error)}`);
      }
    }
    return kept;
  };

  /**
   * Cortex's task in this machine's own project, or null when the project has no folder here (unchosen, or a replaced
   * install): there is nothing of it here to push then, though what runs for it is still stopped.
   */
  const carriedHere = (s: Services, carried: CarriedTask): TaskSummary | null => {
    try {
      return s.workingCopies.carried(carried);
    } catch (error) {
      if (error instanceof AppError && error.code === "CONFLICT") return null;
      throw error;
    }
  };

  const giveUpNow = async (taskId: string, carried?: TaskSummary, noFolder = false): Promise<GaveUp> => {
    const s = deps.services();
    const copies = s.workingCopies;
    const machine = s.settings.get().machineName;
    const task = carried ?? s.tasks.summary(taskId);
    const label = taskLabel(task);
    if (!carried) copies.setLeaving(taskId, true);
    const stopped = await deps.stopper.stop(taskId, `${label} is on another machine now`, carried?.links);
    const root = noFolder ? null : s.projects.get(task.projectId).workspaceRoot;
    const nothing: GaveUp = { id: randomUUID(), ...stopped, pushed: [], kept: [], branches: [] };
    if (!root) return nothing;
    // Read again: the stop may have linked or ended something. Cortex's task is as it sent it.
    const now = carried ?? s.tasks.summary(taskId);
    const defaultBranch = await defaultBranchOf(deps.runGit, root).catch(() => null);
    const found = await taskBranches({
      task: now,
      root,
      defaultBranch,
      runGit: deps.runGit,
    });
    const worktrees = new Set(worktreesOf(s, now, true));
    for (const link of now.links) {
      if (link.kind !== "t3_thread") continue;
      const path = await deps.threadWorktree(link).catch(() => null);
      // A thread in the project's own checkout works in the user's folder, which is theirs to commit.
      if (path && canonicalPath(path) !== canonicalPath(root)) worktrees.add(path);
    }
    const own = new Set([...worktrees].map(canonicalPath));
    const pushed = await pushLeftovers({
      runGit: deps.runGit,
      worktrees: [...worktrees],
      root,
      branches: found.filter((b) => !b.inactive).map((b) => b.name),
      never: [defaultBranch, now.integrationBranch].filter((name): name is string => !!name),
      mergedHeads: mergedHeadsOf(now.links),
      // No task number: GitHub would link it to an issue of its own.
      commitMessage: `wip: what ${machine} had left`,
    });
    // A worktree of the task's branch that nobody made for an agent: whatever is uncommitted there is said, not taken.
    for (const branch of found) {
      if (!branch.worktreePath || own.has(canonicalPath(branch.worktreePath))) continue;
      const status = await deps.runGit(["status", "--porcelain"], branch.worktreePath).catch(() => null);
      if (!status?.stdout.trim()) continue;
      pushed.kept.push({
        path: branch.worktreePath,
        branch: branch.name,
        why: "uncommitted",
        detail: "it isn't a worktree made for the task",
      });
    }
    return { ...nothing, ...pushed };
  };

  return {
    async giveUp(taskId, carried) {
      const s = deps.services();
      const copies = s.workingCopies;
      // Cortex moved the task already: there is no copy to keep, nor a give-up to remember for it.
      if (carried && copies.role(taskId) !== "held") {
        const here = carriedHere(s, carried);
        const going = givingUp.get(taskId) ?? giveUpNow(taskId, here ?? carried.task, here === null);
        givingUp.set(taskId, going);
        return going.finally(() => givingUp.delete(taskId));
      }
      if (copies.role(taskId) !== "held") {
        throw new AppError("NOT_FOUND", `${s.settings.get().machineName} doesn't hold this task`);
      }
      const known = copies.gaveUp(taskId);
      if (known) return known;
      const going = givingUp.get(taskId);
      if (!going) notMerging(s, taskId);
      if (going && copies.leaving(taskId)) return going;
      if (going) {
        // The board kept the task here while that one went on: what started since has to be stopped too.
        await going.catch(() => {});
        return this.giveUp(taskId);
      }
      const next = giveUpNow(taskId)
        .then((report) => {
          // Kept after all, or released, while it went on.
          if (copies.leaving(taskId)) copies.setGaveUp(taskId, report);
          return report;
        })
        .finally(() => givingUp.delete(taskId));
      givingUp.set(taskId, next);
      return next;
    },

    keep: (taskId) => deps.services().workingCopies.setLeaving(taskId, null),

    async release(taskId, query) {
      const s = deps.services();
      const copies = s.workingCopies;
      if (copies.role(taskId) !== "held") return copies.release(taskId);
      notMerging(s, taskId);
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
      const kept = await cleanUp(worktreesOf(s, task), query.mergedHeads?.split(",") ?? []);
      // Something may have started while git worked: the task stays, and the board tries again later.
      notMerging(s, taskId);
      if (query.ifIdle) {
        const reason = busy(s, taskId);
        if (reason) throw new AppError("CONFLICT", `${reason}; it comes back once that ends`);
      }
      return copies.release(taskId, { reason: query.handBack, kept });
    },

    async codeState(taskId, request) {
      const s = deps.services();
      if (request && s.workingCopies.role(taskId) !== "held") {
        const here = carriedHere(s, request.carried);
        const root = here ? s.projects.get(here.projectId).workspaceRoot : null;
        const task = here ?? request.carried.task;
        const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
        const worktrees = new Set(worktreesOf(s, task, true, request.worktrees));
        // A thread's worktree: Cortex's task names its threads, and this machine records no run for them.
        for (const link of task.links) {
          if (!root || link.kind !== "t3_thread") continue;
          const path = await deps.threadWorktree(link).catch(() => null);
          // A thread in the project's own checkout: taskCodeState reads it only while it is on the task's branch.
          if (path && canonicalPath(path) !== canonicalPath(root)) worktrees.add(path);
        }
        return taskCodeState({
          task,
          root,
          defaultBranch,
          runGit: deps.runGit,
          worktrees: [...worktrees],
          lastCommits: true,
        });
      }
      if (s.workingCopies.role(taskId) !== "held") {
        throw new AppError("NOT_FOUND", `${s.settings.get().machineName} doesn't hold this task`);
      }
      const task = s.tasks.summary(taskId);
      const root = s.projects.get(task.projectId).workspaceRoot;
      const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
      return taskCodeState({
        task,
        root,
        defaultBranch,
        runGit: deps.runGit,
        worktrees: worktreesOf(s, task, true, request?.worktrees),
        lastCommits: Boolean(request),
      });
    },

    async clean({ carried, mergedHeads, worktrees }) {
      const s = deps.services();
      // Only its id and links are read, so a project with no folder here is cleaned all the same: refusing would keep
      // a finished task on this machine for good.
      const { task } = carried;
      const machine = s.settings.get().machineName;
      if (deps.jobs.runningFor(task.id)) {
        throw new AppError("CONFLICT", `${machine} is still running a job for ${taskLabel(task)}`);
      }
      return {
        kept: await cleanUp(worktreesOf(s, task, false, worktrees), mergedHeads),
      };
    },
  };
}
