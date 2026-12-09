import { existsSync } from "node:fs";
import { basename } from "node:path";
import { defaultRunGit, type RunGit } from "../integrations/backup.ts";
import { logInfo, messageOf } from "../integrations/util.ts";
import { track } from "../integrations/loopMonitor.ts";
import type { Logger } from "../integrations/util.ts";
import type { AutopilotRun } from "@repo/contracts";
import type { Services } from "../services/types.ts";
import { AUTOPILOT_BRANCH_PREFIX, deleteRunBranch, mergedHeadsOf, removeWorktree, tipInMerged } from "./worktrees.ts";

export const WORKTREE_CLEANUP_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface WorktreeCleanup {
  /** One pass over finished headless runs; resolves when it is done. */
  sweep(): Promise<void>;
  start(): void;
  stop(): void;
}

/**
 * Removes the worktrees of finished headless runs once the task's PR has merged, or once the run is older than the
 * engine's retention. A worktree with uncommitted changes is kept and logged once; removing it is the user's call.
 * A run that did nothing there (skipped, or a second run of its automation on the task while another was going)
 * loses a worktree with no changes and no commits at once, with its branch: nobody will carry on from it. Any other
 * run's keeps it until then, so its session can still be resumed in it.
 *
 * A branch goes with its worktree: by force when its tip is in what the task's PR merged (squashed, so git can't see
 * it), else only when nothing unpushed would be lost (deleteRunBranch). A due run whose worktree is already gone has
 * its leftover branch deleted the same way, found through the run record, never by name alone.
 */
export function createWorktreeCleanup(deps: {
  services: () => Services;
  runGit?: RunGit;
  now?: () => number;
  log?: Logger;
}): WorktreeCleanup {
  const runGit = deps.runGit ?? defaultRunGit;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? console;
  /** Dirty worktrees already logged, so each is reported once per server run rather than every hour. */
  const reported = new Set<string>();
  let sweeping: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const mergedHeads = (s: Services, taskId: string | null): string[] | null => {
    if (!taskId) return null;
    try {
      const links = s.tasks.summary(taskId).links;
      return links.some((l) => l.kind === "pr" && l.snapshot?.state === "merged") ? mergedHeadsOf(links) : null;
    } catch {
      return null;
    }
  };

  /** The checkout the run worked from: kept on the run, else its project's folder for runs from before that was. */
  const checkoutOf = (s: Services, run: AutopilotRun): string | null => {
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
  const overlapped = (s: Services, run: AutopilotRun): boolean => {
    if (!run.taskId || !run.startedAt) return false;
    const from = Date.parse(run.startedAt);
    try {
      return s.autopilot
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

  const isOld = (run: AutopilotRun, retentionMs: number) => now() - Date.parse(run.finishedAt!) >= retentionMs;

  const pass = async () => {
    const s = deps.services();
    const retentionMs = s.autopilot.engine().worktreeRetentionDays * DAY_MS;
    /** Runs whose worktree is gone, by checkout: a stale entry may be left, and the branch may still be there. */
    const leftovers = new Map<string, AutopilotRun[]>();
    for (const run of s.autopilot.finishedWithWorktree()) {
      const path = run.worktreePath!;
      if (!existsSync(path)) {
        // Its task is looked up only once its branch turns out to be still there: most are long gone.
        const checkout = checkoutOf(s, run);
        if (checkout) leftovers.set(checkout, [...(leftovers.get(checkout) ?? []), run]);
        continue;
      }
      const heads = mergedHeads(s, run.taskId);
      const due = isOld(run, retentionMs) || heads !== null;
      if (!due && run.status !== "skipped" && !overlapped(s, run)) continue;
      try {
        // Force only for a tip that is in what merged: a task reopened after its merge keeps later unpushed commits.
        const mergedBranch = heads !== null && (await tipInMerged(runGit, path, "HEAD", heads));
        const outcome = await removeWorktree(runGit, path, { onlyEmpty: !due, mergedBranch });
        if (outcome === "dirty" && !reported.has(path)) {
          reported.add(path);
          log.warn(`[autopilot] kept the worktree ${path}: it has uncommitted changes`);
        }
      } catch (error) {
        log.warn(`[autopilot] couldn't remove the worktree ${path}: ${messageOf(error)}`);
      }
    }
    for (const [checkout, runs] of leftovers) {
      if (!existsSync(checkout)) continue;
      try {
        // A worktree folder deleted by hand leaves its entry behind, and git won't delete a branch an entry has out.
        await runGit(["worktree", "prune"], checkout);
        await deleteLeftoverBranches(s, checkout, runs, retentionMs);
      } catch (error) {
        log.warn(`[autopilot] couldn't clean up the branches in ${checkout}: ${messageOf(error)}`);
      }
    }
  };

  /** Deletes the leftover branches of these runs that are due (one `for-each-ref` finds the ones still there). */
  const deleteLeftoverBranches = async (
    s: Services,
    checkout: string,
    runs: readonly AutopilotRun[],
    retentionMs: number,
  ) => {
    const refs = await runGit(
      ["for-each-ref", "--format=%(refname:short)", `refs/heads/${AUTOPILOT_BRANCH_PREFIX}`],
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
      const branch = `${AUTOPILOT_BRANCH_PREFIX}${name}`;
      if (!name.endsWith(`-${run.id.slice(0, 8)}`) || !existing.has(branch)) continue;
      const heads = mergedHeads(s, run.taskId);
      if (heads === null && !isOld(run, retentionMs)) continue;
      const deleted =
        heads !== null && (await tipInMerged(runGit, checkout, `refs/heads/${branch}`, heads))
          ? (await runGit(["branch", "-D", branch], checkout)).code === 0
          : await deleteRunBranch(runGit, checkout, branch);
      if (deleted) logInfo(log, "autopilot", `deleted the branch ${branch}: its run's worktree is gone`);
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
