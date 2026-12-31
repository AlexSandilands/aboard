import { existsSync } from "node:fs";
import { basename } from "node:path";
import { defaultRunGit, type RunGit } from "../integrations/backup/backup.ts";
import { logInfo, messageOf } from "../integrations/util.ts";
import { track } from "../integrations/loopMonitor.ts";
import type { Logger } from "../integrations/util.ts";
import type { SailRun } from "@repo/contracts";
import type { Services } from "../services/types.ts";
import { folderLooks, type FolderLooks } from "../fleet/runner/folderLooks.ts";
import { SAIL_BRANCH_PREFIXES, deleteRunBranch, removeWorktree, repositoryOfWorktree } from "./worktrees.ts";

export const WORKTREE_CLEANUP_INTERVAL_MS = 60 * 60_000;
/** How long a finished headless run's worktree is kept while its PR hasn't merged. */
export const WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export interface WorktreeCleanup {
  /** One pass over finished headless runs; resolves when it is done. */
  sweep(): Promise<void>;
  start(): void;
  stop(): void;
}

/**
 * Removes the worktrees of finished headless runs once the run is over a week old. A worktree with
 * uncommitted changes is kept and logged once; removing it is the user's call. One whose work is in a merged PR goes
 * sooner, when Cortex tells the machine (runnerRelease's clean): a runner keeps no tasks, so it can't see the merge.
 * A run that did nothing there (skipped, or a second run of its automation on the task while another was going)
 * loses a worktree with no changes and no commits at once, with its branch: nobody will carry on from it. Any other
 * run's keeps it until then, so its session can still be resumed in it.
 *
 * A branch goes with its worktree only when nothing unpushed would be lost (deleteRunBranch). A due run whose worktree
 * is already gone has its leftover branch deleted the same way, found through the run record, never by name alone.
 */
export function createWorktreeCleanup(deps: {
  services: () => Services;
  runGit?: RunGit;
  /** How a project's checkout is looked up, as this runs by itself; the runner's own way unless a test sets it. */
  looks?: FolderLooks;
  now?: () => number;
  log?: Logger;
}): WorktreeCleanup {
  const runGit = deps.runGit ?? defaultRunGit;
  const looks = deps.looks ?? folderLooks;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  /** Dirty worktrees already logged, so each is reported once per server run rather than every hour. */
  const reported = new Set<string>();
  let sweeping: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  /** The checkout the run worked from: kept on the run, else its project's folder for runs from before that was. */
  const checkoutOf = (s: Services, run: SailRun): string | null => {
    if (run.checkoutPath) return run.checkoutPath;
    if (!run.projectId) return null;
    try {
      return s.projects.get(run.projectId).workspaceRoot ?? null;
    } catch {
      return null;
    }
  };

  /**
   * Whether this run was a second start: another real run of the same automation on the task began before it (by id
   * on a tie, so exactly one of a pair counts) and was still going when it began. The first one did the work.
   */
  const overlapped = (s: Services, run: SailRun): boolean => {
    if (!run.taskId || !run.startedAt) return false;
    const from = Date.parse(run.startedAt);
    try {
      return s.sail
        .runsForTask(run.taskId, 50)
        .some(
          (o) =>
            o.id !== run.id &&
            !o.dryRun &&
            o.automation === run.automation &&
            o.startedAt !== null &&
            (Date.parse(o.startedAt) < from || (Date.parse(o.startedAt) === from && o.id < run.id)) &&
            (o.finishedAt === null || Date.parse(o.finishedAt) >= from),
        );
    } catch {
      return false;
    }
  };

  const isOld = (run: SailRun) => now() - Date.parse(run.finishedAt!) >= WORKTREE_RETENTION_MS;

  const pass = async () => {
    const s = deps.services();
    /** Whether the checkout a worktree belongs to answers, once for each in a pass: removing one starts git there. */
    const answered = new Map<string, boolean>();
    const checkoutAnswers = async (worktree: string): Promise<boolean> => {
      const repository = repositoryOfWorktree(worktree);
      if (!repository) return true;
      if (!answered.has(repository)) answered.set(repository, (await looks.look([repository])).has(repository));
      return answered.get(repository)!;
    };
    /** Runs whose worktree is gone, by checkout: a stale entry may be left, and the branch may still be there. */
    const leftovers = new Map<string, SailRun[]>();
    for (const run of s.sail.finishedWithWorktree()) {
      const path = run.worktreePath!;
      if (!existsSync(path)) {
        // Its task is looked up only once its branch turns out to be still there: most are long gone.
        const checkout = checkoutOf(s, run);
        if (checkout) leftovers.set(checkout, [...(leftovers.get(checkout) ?? []), run]);
        continue;
      }
      const due = isOld(run);
      if (!due && run.status !== "skipped" && !overlapped(s, run)) continue;
      try {
        // Left for a later pass while its checkout is on a drive that doesn't answer.
        if (!(await checkoutAnswers(path))) continue;
        const outcome = await removeWorktree(runGit, path, { onlyEmpty: !due });
        if (outcome === "dirty" && !reported.has(path)) {
          reported.add(path);
          log.warn(`[sail] kept the worktree ${path}: it has uncommitted changes`);
        }
      } catch (error) {
        log.warn(`[sail] couldn't remove the worktree ${path}: ${messageOf(error)}`);
      }
    }
    // Only in a checkout that answers: starting git in one on a dead drive would hold the whole runner.
    const seen = await looks.look(leftovers.keys());
    for (const [checkout, runs] of leftovers) {
      if (seen.get(checkout)?.state !== "folder") continue;
      try {
        // A worktree folder deleted by hand leaves its entry behind, and git won't delete a branch an entry has out.
        await runGit(["worktree", "prune"], checkout);
        await deleteLeftoverBranches(s, checkout, runs);
      } catch (error) {
        log.warn(`[sail] couldn't clean up the branches in ${checkout}: ${messageOf(error)}`);
      }
    }
  };

  /** Deletes the leftover branches of these runs that are due (one `for-each-ref` finds the ones still there). */
  const deleteLeftoverBranches = async (s: Services, checkout: string, runs: readonly SailRun[]) => {
    const refs = await runGit(
      ["for-each-ref", "--format=%(refname:short)", ...SAIL_BRANCH_PREFIXES.map((prefix) => `refs/heads/${prefix}`)],
      checkout,
    );
    if (refs.code !== 0) return;
    const existing = new Set(
      refs.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    );
    for (const run of runs) {
      // createWorktree names the branch after the worktree folder, which ends with the run's id.
      const name = basename(run.worktreePath!);
      const branch = SAIL_BRANCH_PREFIXES.map((prefix) => `${prefix}${name}`).find((b) => existing.has(b));
      if (!name.endsWith(`-${run.id.slice(0, 8)}`) || !branch) continue;
      if (!isOld(run)) continue;
      const deleted = await deleteRunBranch(runGit, checkout, branch);
      if (deleted) logInfo(log, "sail", `deleted the branch ${branch}: its run's worktree is gone`);
    }
  };

  const sweep = () => {
    sweeping ??= pass().finally(() => {
      sweeping = null;
    });
    return sweeping;
  };

  return {
    sweep,
    start() {
      const tracked = () => void track("worktree cleanup", sweep);
      timer ??= setInterval(tracked, WORKTREE_CLEANUP_INTERVAL_MS);
      tracked();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
