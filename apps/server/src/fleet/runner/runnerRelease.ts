import { randomUUID } from "node:crypto";
import {
  isRunningSession,
  taskLabel,
  type CarriedTask,
  type CleanTaskRequest,
  type CodeStateRequest,
  type CleanedTask,
  type GaveUp,
  type KeptWorktree,
  type TaskCodeState,
  type TaskLink,
  type TaskSummary,
  basesOf,
} from "@repo/contracts";
import {
  canonicalPath,
  defaultBranchOf,
  mergedHeadsOf,
  isInside,
  removeWorktree,
  repositoryOfWorktree,
  tipInMerged,
  SAIL_BRANCH_PREFIXES,
} from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { taskCodeState } from "../../integrations/git/codeState.ts";
import type { TaskStopper } from "../../integrations/agents/stopTask.ts";
import type { ThreadLink } from "../../integrations/t3/t3.ts";
import { taskBranches, type WorktreeFolders } from "../../integrations/git/taskBranches.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { FolderGate } from "./folderReads.ts";
import { folderLooks, ownFolder, type FolderLooks } from "./folderLooks.ts";
import type { MachineJobs } from "./jobs.ts";
import { COMMITS_SHOWN, pushLeftovers } from "./leftovers.ts";
import { FolderSilentError, openProjectFolder } from "./projectFolders.ts";
import { SESSION_BRANCH_PREFIX } from "./runnerInteractive.ts";

// A runner letting go of a task its board took away or is done with (docs/features/fleet.md#handing-a-finished-task-back).
// It keeps no copy of the task: the board's call carries it (ADR 0042). Giving a task up stops what works on it here and
// pushes what wasn't; cleaning up after one removes the worktrees made for it that hold nothing to lose, with their
// branches, and names the rest.

/** How many of a task's runs are looked at for a worktree: far more than one task ever has. */
const RUNS_LOOKED_AT = 500;

/** What the give-ups of one loss did, kept so that the answer that arrives says all of it. */
interface LossReport {
  /** The answer's id, the same each time the loss is asked about. */
  id: string;
  /** The task's fence count at the loss; undefined when the board sent none. */
  fence: number | undefined;
  /** What an answer already said: repeated for this loss only, as the answer may have been lost. */
  said: Pick<GaveUp, "stopped" | "pushed">;
  /** What a try stopped before it failed, in no answer yet: the next give-up says it, whichever loss that is for. */
  unsaid: string[];
}

/** Two tries' pushes, by branch, the later try's commits first. */
const mergePushed = (earlier: GaveUp["pushed"], later: GaveUp["pushed"]): GaveUp["pushed"] => {
  const merged = new Map(earlier.map((push) => [push.branch, push]));
  for (const push of later) {
    const before = merged.get(push.branch);
    merged.set(push.branch, {
      branch: push.branch,
      commits: [...push.commits, ...(before?.commits ?? [])].slice(0, COMMITS_SHOWN),
      count: push.count + (before?.count ?? 0),
    });
  }
  return [...merged.values()];
};

export interface RunnerRelease {
  /**
   * What a task Cortex sent with the request (ADR 0042) has of its code here: what origin doesn't have, and the newest
   * commit on each of its branches (Orchestrate's machine_status).
   */
  codeState(request: CodeStateRequest): Promise<TaskCodeState>;
  /**
   * The board has taken the task away (fleet.md#the-old-machine-gives-up): stops what works on it here, then pushes
   * what wasn't, each to the branch it was on. `fence`: the task's fence count at the loss, below which nothing sent for
   * it starts here any more; asked again for the same loss while that goes on, it answers the same. Asked again once it
   * has answered, it stops and pushes again and answers with what both tries did (not for a task no longer on the
   * board, which has no Logbook). A later loss waits for one still going, then stops again, and repeats nothing already
   * answered. `links`: what to stop beside the task's own.
   */
  giveUp(
    taskId: string,
    carried: CarriedTask | undefined,
    fence?: number,
    links?: readonly TaskLink[],
  ): Promise<GaveUp>;
  /**
   * Cortex is done with the task here (ADR 0042): removes the worktrees this machine made for it that hold nothing to
   * lose, and answers the ones it kept. Refused while something works on the task here.
   */
  clean(request: CleanTaskRequest): Promise<CleanedTask>;
}

export function createRunnerRelease(deps: {
  services: () => Services;
  jobs: Pick<MachineJobs, "runningFor" | "sentSince">;
  runGit: RunGit;
  /** Where this machine makes worktrees: only folders under it are ever removed. */
  worktreesDir: string;
  /** This machine's instance id: a session link that names another machine names a folder there, not here. */
  instanceId: string;
  stopper: Pick<TaskStopper, "stop">;
  /**
   * Whether a start Cortex sent for the task (a thread, a message, a CLI session) is still under way here, under a
   * grant that isn't a job's: clean-up waits for it as for a job (`RunnerInteractive.startingFor`).
   */
  starting?: (taskId: string) => boolean;
  /** The worktree of a thread in this machine's T3 Code; null for another's, one with none, or when it can't say. */
  threadWorktree: (link: ThreadLink) => Promise<string | null>;
  /** Opens a project's folder before any git in it; the runner's own unless a test sets it. */
  folderGate?: FolderGate;
  /** Looks up a session's folder, which may be a project's; the runner's own way unless a test sets it. */
  looks?: FolderLooks;
  log?: Logger;
}): RunnerRelease {
  const log = deps.log ?? console;
  const looks = deps.looks ?? folderLooks;
  /**
   * Give-ups going, by task and the loss's fence count: a board that asks again (its answer was lost) waits for the same
   * one. `latest`, by task: the last one asked for, which the next loss of the task waits for before its own stop.
   */
  const givingUp = new Map<string, Promise<GaveUp>>();
  const latest = new Map<string, Promise<unknown>>();
  /**
   * The last loss of each task that had something to say, by task. Kept after the answer, which may be lost on its way:
   * the board then asks about the same loss again, with nothing left here to stop or push. In memory only.
   */
  const reports = new Map<string, LossReport>();

  /** The worktrees of the task's own runs, and of those Cortex sent for it, which name it only in their key (`adopt`). */
  const runWorktrees = (s: Services, task: TaskSummary): string[] =>
    [...s.sail.runsForTask(task.id, RUNS_LOOKED_AT), ...s.sail.adoptedForTask(task.id)].flatMap((run) =>
      run.worktreePath ? [run.worktreePath] : [],
    );

  /**
   * Looks up the folders `worktreesOf` judges next, which are a project's for a session in its checkout. One that a link
   * leads to and that would be judged the task's must answer itself, as git is started there next: throws while it doesn't.
   */
  const lookUpWorktrees = async (s: Services, task: TaskSummary, more: readonly string[] = []): Promise<void> => {
    const own = ownFolder(deps.worktreesDir, looks);
    const paths = new Set([
      ...more,
      ...runWorktrees(s, task),
      ...task.links.flatMap((link) =>
        link.kind === "agent_session" && link.ref.machine?.id === deps.instanceId ? [link.ref.cwd] : [],
      ),
    ]);
    await own.look(paths);
    for (const path of paths) {
      if (own.plain(path) || !isInside(own.real(path), own.root)) continue;
      await openProjectFolder(path, { gate: deps.folderGate, read: () => looks.lookOpened(path) });
    }
  };

  const open = (folder: string): Promise<void> => openProjectFolder(folder, { gate: deps.folderGate });

  /** How the task's worktrees and its sessions' folders are read: all but those on this machine's own disk may not answer. */
  const worktreeFolders = (): WorktreeFolders => {
    const own = ownFolder(deps.worktreesDir, looks);
    return {
      look: own.look,
      real: own.real,
      async opens(path) {
        if (own.plain(path)) return true;
        try {
          await open(path);
          return true;
        } catch (error) {
          if (error instanceof FolderSilentError) return false;
          throw error;
        }
      },
    };
  };

  /**
   * The worktrees this machine made for the task: its runs' and its sessions', under the worktrees folder only. After
   * `lookUpWorktrees`, as nothing may be awaited where it is called.
   */
  const worktreesOf = (
    s: Services,
    task: TaskSummary,
    includeRunning = false,
    more: readonly string[] = [],
  ): string[] => {
    const own = ownFolder(deps.worktreesDir, looks);
    const paths = new Set<string>([...more, ...runWorktrees(s, task)]);
    for (const link of task.links) {
      // Only a session that ran here: one on another machine names a folder there, whatever is at that path here. A
      // session whose process is still alive (idle at its prompt, waiting for the user) keeps its folder, and so
      // does one linked too recently for its status to have been read.
      if (
        link.kind === "agent_session" &&
        link.ref.machine?.id === deps.instanceId &&
        (includeRunning || (link.snapshot && !isRunningSession(link.snapshot.status)))
      ) {
        paths.add(link.ref.cwd);
      }
    }
    // Never a project's own checkout, nor anything else the user keeps: only what this machine made for runs.
    return [...paths].filter((path) => {
      const real = own.real(path);
      return real !== own.root && isInside(real, own.root);
    });
  };

  /** Removes the task's worktrees that hold nothing to lose; returns the ones kept. */
  const cleanUp = async (
    paths: readonly string[],
    mergedHeads: readonly string[],
    onlyMerged: boolean,
  ): Promise<KeptWorktree[]> => {
    const kept: KeptWorktree[] = [];
    for (const path of paths) {
      try {
        const merged = await tipInMerged(deps.runGit, path, "HEAD", mergedHeads);
        // Not what a merged PR ended at, on a task still open: it may be another PR's, so it stays, and isn't news.
        if (onlyMerged && !merged) continue;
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
   * The board's task in this machine's own project, or null when the project has no folder here (unchosen, or a replaced
   * install): there is nothing of it here to push then, though what runs for it is still stopped. Throws when the folder
   * doesn't open in time, which says nothing of what is in it; opened first, as git is started there next.
   */
  const carriedHere = async (s: Services, carried: CarriedTask): Promise<TaskSummary | null> => {
    try {
      const task = await s.workingCopies.carried(carried);
      const root = s.projects.get(task.projectId).workspaceRoot;
      if (root) await open(root);
      return task;
    } catch (error) {
      if (error instanceof AppError && error.code === "CONFLICT" && !(error instanceof FolderSilentError)) return null;
      throw error;
    }
  };

  /** A task no longer on the board: what works on it here stops, and nothing is pushed, with no task to say where. */
  const stopGone = async (taskId: string, links: readonly TaskLink[], fence?: number): Promise<GaveUp> => {
    const stopped = await deps.stopper.stop(taskId, "it is no longer on the board", links, fence);
    return { id: `gone:${taskId}`, ...stopped, pushed: [], kept: [], branches: [] };
  };

  const giveUpNow = async (carried: CarriedTask, links: readonly TaskLink[], fence?: number): Promise<GaveUp> => {
    const s = deps.services();
    const machine = s.settings.get().machineName;
    const { task: lost } = carried;
    // Before its folder is looked up, which may not answer: what works on it is stopped all the same.
    // Only what was sent before the loss (`fence`): a run sent since, the task handed back meanwhile, goes on.
    const stopped = await deps.stopper.stop(
      lost.id,
      `${taskLabel(lost)} is on another machine now`,
      [...lost.links, ...links],
      fence,
    );
    const before = reports.get(lost.id);
    // The same loss asked about again, which takes a fence count to tell from a later one.
    const again = fence !== undefined && before?.fence === fence ? before : null;
    const report: LossReport = {
      id: again?.id ?? randomUUID(),
      fence,
      said: again?.said ?? { stopped: [], pushed: [] },
      unsaid: [...(before?.unsaid ?? []), ...stopped.stopped],
    };
    const keep = () => {
      const { said, unsaid } = report;
      if (said.stopped.length + said.pushed.length + unsaid.length > 0) reports.set(lost.id, report);
    };
    // Before a folder is opened, which may fail.
    keep();
    /** This try's answer, with what the loss's earlier ones did. */
    const answer = (did: Pick<GaveUp, "pushed" | "kept" | "branches">): GaveUp => {
      report.said = {
        stopped: [...report.said.stopped, ...report.unsaid],
        pushed: mergePushed(report.said.pushed, did.pushed),
      };
      report.unsaid = [];
      keep();
      // With no count, the same loss asked about again can't be told from a later one.
      if (fence === undefined) reports.delete(lost.id);
      return { ...did, id: report.id, left: stopped.left, ...report.said };
    };
    const task = await carriedHere(s, carried);
    const root = task && s.projects.get(task.projectId).workspaceRoot;
    if (!root) return answer({ pushed: [], kept: [], branches: [] });
    // The worktrees of runs sent since the loss aren't pushed under it: by their jobs while known, and by the count each
    // run was kept with once its job is forgotten. Asked again before each step that would take a worktree, as a run
    // sent since can be kept while git is read.
    const newerNow = (): Set<string> => {
      if (fence === undefined) return new Set();
      const ids = [
        ...deps.jobs.sentSince(task.id, fence),
        ...s.sail
          .adoptedForTask(task.id)
          .filter((run) => (s.sail.adoptedFence(run.id) ?? -1) >= fence)
          .map((run) => run.id),
      ];
      return new Set(
        ids.flatMap((id) => {
          const path = s.sail.adopted(id)?.worktreePath;
          return path ? [canonicalPath(path)] : [];
        }),
      );
    };
    const taken = (path: string) => newerNow().has(canonicalPath(path));
    await lookUpWorktrees(s, task);
    const folders = worktreeFolders();
    // One snapshot, before git is asked anything: the worktrees to take and those that aren't the loss's. None is added
    // after an await, when a run sent since may have been kept in one.
    const newer = newerNow();
    const worktrees = new Set(worktreesOf(s, task, true).filter((path) => !newer.has(canonicalPath(path))));
    const defaultBranch = await defaultBranchOf(deps.runGit, root).catch(() => null);
    // A session another machine ran names a folder there, whatever is at that path here.
    const found = await taskBranches({
      task,
      root,
      defaultBranch,
      runGit: deps.runGit,
      machineId: deps.instanceId,
      folders,
    });
    // Nor their branches, which another worktree of the task's must not be pushed to either.
    const newerBranches = new Set<string>();
    const branchOf = async (path: string) => {
      const head = await deps.runGit(["rev-parse", "--abbrev-ref", "HEAD"], path).catch(() => null);
      if (head?.code === 0 && head.stdout.trim() !== "HEAD") newerBranches.add(head.stdout.trim());
    };
    for (const path of newer) await branchOf(path);
    for (const link of task.links) {
      if (link.kind !== "t3_thread") continue;
      const path = await deps.threadWorktree(link).catch(() => null);
      if (!path) continue;
      // Git is started there next. One that doesn't open in time may hold work, so the give-up fails and is asked again.
      await open(path);
      // A thread in the project's own checkout works in the user's folder, which is theirs to commit. Nor is one a run
      // sent since works in.
      if (canonicalPath(path) !== canonicalPath(root) && !taken(path)) worktrees.add(path);
    }
    // Runs kept meanwhile: their branches too are left alone.
    for (const path of newerNow()) if (!newer.has(path)) await branchOf(path);
    const own = new Set([...worktrees].map(canonicalPath));
    // A worktree of the task's branch that nobody made for an agent: whatever is uncommitted there is said, not taken.
    // Opened before anything is pushed, so that a give-up that fails here says all it did when it is asked again.
    const others = found.filter((branch) => branch.worktreePath && !own.has(folders.real(branch.worktreePath)));
    for (const { worktreePath } of others) if (worktreePath) await open(worktreePath);
    const pushed = await pushLeftovers({
      runGit: deps.runGit,
      worktrees: [...worktrees].filter((path) => !taken(path)),
      root,
      branches: found.filter((b) => !b.inactive && !newerBranches.has(b.name)).map((b) => b.name),
      never: [defaultBranch, ...basesOf(task)].filter((name): name is string => !!name),
      mergedHeads: mergedHeadsOf(task.links),
      // No task number: GitHub would link it to an issue of its own.
      commitMessage: `wip: what ${machine} had left`,
      taken,
    });
    for (const branch of others) {
      if (!branch.worktreePath) continue;
      const status = await deps.runGit(["status", "--porcelain"], branch.worktreePath).catch(() => null);
      if (!status?.stdout.trim()) continue;
      pushed.kept.push({
        path: branch.worktreePath,
        branch: branch.name,
        why: "uncommitted",
        detail: "it isn't a worktree made for the task",
      });
    }
    return answer(pushed);
  };

  return {
    giveUp(taskId, carried, fence, links = []) {
      // First, before anything is awaited: what Cortex sent before the loss is refused from now on.
      if (fence !== undefined) deps.services().holds.revoke(taskId, fence);
      const key = `${taskId}:${fence ?? ""}`;
      const joined = givingUp.get(key);
      if (joined) return joined;
      // Another loss of the task still being given up: this one goes after it, with a stop of its own, as what was
      // started here since (handed back, then taken again) is this loss's to stop.
      const before = latest.get(taskId) ?? Promise.resolve();
      const going = before
        .catch(() => {})
        .then(() => (carried ? giveUpNow(carried, links, fence) : stopGone(taskId, links, fence)));
      givingUp.set(key, going);
      latest.set(taskId, going);
      void going
        .catch(() => {})
        .finally(() => {
          if (givingUp.get(key) === going) givingUp.delete(key);
          if (latest.get(taskId) === going) latest.delete(taskId);
        });
      return going;
    },

    async codeState(request) {
      const s = deps.services();
      const here = await carriedHere(s, request.carried);
      const root = here ? s.projects.get(here.projectId).workspaceRoot : null;
      const task = here ?? request.carried.task;
      const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
      // One that doesn't answer is said to be unknown below, rather than failing the whole answer.
      await lookUpWorktrees(s, task, request.worktrees).catch((error: unknown) => {
        if (!(error instanceof FolderSilentError)) throw error;
      });
      const worktrees = new Set(worktreesOf(s, task, true, request.worktrees));
      // A thread's worktree: Cortex's task names its threads, and this machine records no run for them.
      for (const link of task.links) {
        if (!root || link.kind !== "t3_thread") continue;
        // The project's own checkout is left out there: it is read only while it is on the task's branch.
        const path = await deps.threadWorktree(link).catch(() => null);
        if (path) worktrees.add(path);
      }
      return taskCodeState({
        task,
        root,
        defaultBranch,
        runGit: deps.runGit,
        worktrees: [...worktrees],
        lastCommits: true,
        machineId: deps.instanceId,
        folders: worktreeFolders(),
      });
    },

    async clean({ carried, mergedHeads, worktrees, onlyMerged }) {
      const s = deps.services();
      // Only its id and links are read, so a project with no folder here is cleaned all the same: refusing would keep
      // a finished task on this machine for good.
      const { task } = carried;
      const machine = s.settings.get().machineName;
      // Before what says it may be cleaned, which something started meanwhile would change.
      await lookUpWorktrees(s, task, worktrees);
      // Removing a worktree starts git in the checkout it belongs to: while that doesn't open, Cortex asks again.
      const repositories = worktreesOf(s, task, false, worktrees).flatMap((path) => repositoryOfWorktree(path) ?? []);
      for (const repository of new Set(repositories)) await open(repository);
      if (deps.jobs.runningFor(task.id)) {
        throw new AppError("CONFLICT", `${machine} is still running a job for ${taskLabel(task)}`);
      }
      // Its grant may still be used: cleaned up, Cortex would end the task's wait for it (`holds.cleanedUp`).
      if (deps.starting?.(task.id)) {
        throw new AppError("CONFLICT", `${machine} is still starting something for ${taskLabel(task)}`);
      }
      return {
        kept: await cleanUp(worktreesOf(s, task, false, worktrees), mergedHeads, onlyMerged),
      };
    },
  };
}
