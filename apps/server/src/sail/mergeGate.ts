import {
  SAIL_ACTIVE_STATUSES,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  checksWait,
  clockTime,
  awaitsGo,
  isOfRepository,
  isUnapproved,
  reviewsTaskPrs,
  pointsToFix,
  reviewIsInProgress,
  saysBlocked,
  signOffReason,
  type SailRun,
  type PrChanges,
  type PrRef,
  type TaskLink,
  type TaskSummary,
  isNamedTarget,
  taskLabel,
  taskTarget,
} from "@repo/contracts";
import { describeUnresolved } from "../integrations/git/prMerge.ts";
import type { Services } from "../services/types.ts";
import { pausedItself } from "./pauseText.ts";
import { reviewerAtHeadLabel, taskPrReviewsAtHead } from "./prReviewers.ts";

// The gate every board-made merge passes: Sail's into an epic's branch (automations/mergeEpicPrs.ts), and a flagged
// task's into its target branch or the default one (automations/mergeIntoMain.ts, merge_task_pr in commands/actions/taskWork.ts).

export type PrLink = Extract<TaskLink, { kind: "pr" }> & { ref: PrRef };

export const isPrLink = (link: TaskLink): link is PrLink => link.kind === "pr" && link.ref !== null;

/** GitHub refusing a merge because a branch rule wants an approving review: the reviewer's to give, not the user's. */
export const NEEDS_APPROVAL = /approving review|review is required|reviews? required/i;

/**
 * A skipped merge run's output when GitHub refused for want of an approval GitHub's read didn't show. It counts as a
 * try (so a refusal that never passes ends flagged after the last one), and records the PR as the host last read it,
 * so the next try waits for something to change there (a review bumps the PR's `updatedAt`).
 */
export const approvalRefusal = (link: TaskLink) => {
  const snapshot = link.kind === "pr" ? link.snapshot : null;
  return {
    retry: true,
    approval: true,
    prUpdatedAt: snapshot?.updatedAt ?? null,
    reviewDecision: snapshot?.reviewDecision ?? null,
  };
};

/** How long after a failed try at a merge that may pass the next one waits, whatever wakes a pass meanwhile. */
export const MERGE_RETRY_MS = 60_000;

/**
 * When a head may be tried again after its earlier merge runs (`runs`), or null when nothing holds it back. A pass can
 * come seconds after the last, so without this a failure that takes a moment to pass would use up every try before it
 * did. A re-check tried nothing, and an approval refusal waits for the PR to change (`awaitsApproval`), so neither waits
 * here; one with no `updatedAt` to wait on does.
 */
export function mergeRetryAt(runs: readonly SailRun[]): number | null {
  const failed = runs.filter(
    ({ output }) =>
      output?.retry === true && output.recheck !== true && (output.approval !== true || output.prUpdatedAt === null),
  );
  if (failed.length === 0) return null;
  return Math.max(...failed.map((r) => Date.parse(r.finishedAt ?? r.updatedAt))) + MERGE_RETRY_MS;
}

/**
 * Whether the PR waits for an approving review: GitHub says one is required, or it refused a merge at this head for
 * want of one (a run under `key`, `<prefix>:<linkId>:<headOid>`) and the PR hasn't changed on GitHub since.
 */
export function awaitsApproval(link: PrLink, runs: readonly SailRun[], automation: string, key: string): boolean {
  const snapshot = link.snapshot;
  if (snapshot?.reviewDecision === "review_required") return true;
  return runs.some(
    (r) =>
      r.automation === automation &&
      !r.dryRun &&
      (r.dedupeKey === key || r.dedupeKey.startsWith(`${key}:`)) &&
      r.output?.approval === true &&
      // Without the PR's own time there's nothing to wait on: the next pass tries again, as a counted try.
      r.output.prUpdatedAt !== null &&
      r.output.prUpdatedAt === (snapshot?.updatedAt ?? null) &&
      r.output.reviewDecision === (snapshot?.reviewDecision ?? null),
  );
}

/**
 * When the board first saw the PR at its current head, as the snapshot has it; for one stored before it did, the
 * head's recorded move, else the link's creation.
 */
export const headSeenSince = (link: PrLink, changes: PrChanges | undefined): number =>
  Date.parse(link.snapshot?.headSeenAt ?? changes?.newHead ?? link.createdAt);

/**
 * When the gate stops waiting for checks on a PR none reported on, while that is still to come; null otherwise. For a
 * check that asks to look again then (CheckContext.wakeAt). In a repository with no CI the PR has to be read again
 * after it too, and that read asks for the pass (prPoller.ts).
 */
export function checksWaitEnds(
  services: Services,
  link: PrLink,
  now: number,
  headSince = headSeenSince(link, services.links.prChanges([link.id]).get(link.id)),
): number | null {
  const until = checksWait(link, now, headSince);
  return until !== null && until > now ? until : null;
}

/**
 * Review PRs reviews the task's PR, in Preview too: a merge then waits for its review. In Preview that review
 * never comes, which holds merges back rather than letting a PR through unreviewed.
 */
export const reviewPrsOn = (services: Services, task: TaskSummary): boolean => {
  const automation = services.sail.automations().find((a) => a.key === SAIL_REVIEW_PRS);
  if (!automation) return false;
  const resolved = services.sail.resolve(automation, task.projectId, task.parent?.id ?? null);
  return resolved.enabled && reviewsTaskPrs(resolved);
};

/**
 * Why a PR of another repository than its task's project isn't merged: the project says which branch the task goes into
 * and whether Into main is on, and it says so of its own repository only. A task moved to another project keeps its PR.
 * A project with no repository, as General is, says nothing of any: the settings it goes by are the whole board's, which
 * the PR's own project may have switched off. Nor does the remote its folder on a machine has gained count before the
 * project is keyed by it: any agent there can add one, and the address may be another project's.
 */
export function inOtherRepository(services: Services, task: TaskSummary, link: PrLink): string | null {
  const { title, repository, onMachine } = services.projects.get(task.projectId);
  if (repository && isOfRepository(link.ref, repository)) return null;
  const where = `PR #${link.ref.number} is in ${link.ref.host}/${link.ref.repo}`;
  const move = "Move the task to the project of the PR's repository";
  if (repository) {
    // A PR linked before a rename keeps the old address, and one linked after has the new: either side may be behind.
    return `${where}, but the task's project is ${repository}. ${move}. If the repository was renamed, change the project's address in Settings, or link the PR again by its new address`;
  }
  const orAddress = onMachine ? ", or give this one that address in Settings" : "";
  return `${where}, but the task's project, ${title}, has no repository. ${move}${orAddress}`;
}

const sameCommit = (a: string, b: string): boolean => {
  const [one, other] = [a.toLowerCase(), b.toLowerCase()];
  return Math.min(one.length, other.length) >= 7 && (one.startsWith(other) || other.startsWith(one));
};

/**
 * Why the task's local review doesn't cover what would be merged into a branch somebody named, or null. Only the commit
 * that was reviewed goes there, compared with that branch: a local review comes before the pull request, and with Review
 * PRs off nobody reads what is pushed after it. Nothing is asked where local review is off for the task, nor of the
 * board's own epic branches and tasks with no target, which merge as they did before targets.
 */
function localReviewElsewhere(services: Services, task: TaskSummary, branch: string, head: string): string | null {
  if (!isNamedTarget(taskTarget(task)) || !(task.autoReview ?? services.settings.get().autoReview)) return null;
  const submitted = services.reviews.list(task.id).filter((round) => round.status === "submitted");
  // One that didn't name its round may be a late one of an earlier round: only its findings count, before this.
  const last = submitted.findLast((round) => round.roundNamed);
  const again = "it needs another local review round (start_review), or your own merge";
  if (!last && submitted.length > 0) return `its local review didn't say which round it was for: ${again}`;
  if (!last) {
    return services.reviews.effectiveAutoReview(task.id)
      ? "it has had no local review yet"
      : "it has had no local review, and one needs the task on a machine: start work on it there, turn local review off for it, or merge it yourself";
  }
  if (!last.headSha) return `its local review didn't say which commit it read: ${again}`;
  if (!sameCommit(last.headSha, head)) {
    return `its local review read ${last.headSha.slice(0, 7)}, and the PR is at ${head.slice(0, 7)} now: ${again}`;
  }
  if (last.targetBranch === branch) return null;
  const compared = last.targetBranch ?? "the default branch";
  return `its local review compared it with ${compared}, not ${branch}: ${again}`;
}

/**
 * Why a task's PR can't be merged into `branch` yet, or null when it can. The same rules decide the candidates and
 * re-check them before the merge:
 * - the owner approved the task: an agent may have chosen the branch it goes into, or moved it here itself. What an agent
 *   writes in the plan once work has begun takes no approval back, but it can't change the branch any more;
 * - the PR is of the project's own repository, whose branch and switches these are;
 * - the task is In Review and its PR is open (not a draft), into the branch, at a known head;
 * - its local review loop is over: no round pending, running or stalled, no blocking or major finding open;
 * - Review PRs, when it is on for the task, reviewed this head, found nothing at or above the fix threshold and asks the
 *   user for nothing they haven't signed off (docs/features/sail.md#sign-off); when it is off, the local review read this head, for a branch somebody named (`localReviewElsewhere`);
 * - no review or fix of the task's PRs is running, and no reviewer requested changes on GitHub;
 * - its checks pass, or none has reported for long enough since the head was first seen (GitHub reports none for a
 *   moment after a push): 10 minutes, or 1 in a repository known to have no CI (`checksWait`), and GitHub says it merges cleanly. With required checks, `checks` is their verdict
 *   alone (an optional check that is still running or failing is in `optionalChecks` and doesn't hold a merge back,
 *   as in GitHub's merge box); with none required, every check counts. GitHub's own `mergeState` backs that up: blocked
 *   (by unresolved conversations, say) holds the merge back unless it is only a required review;
 * - a branch somebody named isn't another open task's own.
 */
export function notMergeable(
  services: Services,
  task: TaskSummary,
  link: PrLink,
  branch: string,
  runs: readonly SailRun[],
  timing: { now: number; headSince: number },
): string | null {
  const snapshot = link.snapshot;
  if (task.kind === "epic" || task.archivedAt !== null) return "it isn't an open task";
  if (isUnapproved(task)) {
    return awaitsGo(task.gate?.approval)
      ? "the task waits for the user's go, which turning Sail on for it gives"
      : "the task waits for the user's approval";
  }
  const elsewhere = inOtherRepository(services, task, link);
  if (elsewhere) return elsewhere;
  if (task.status !== "review") return "it isn't in Review";
  if (!snapshot || snapshot.state !== "open") return `PR #${link.ref.number} isn't open and ready for review`;
  if (snapshot.baseRef !== branch) return `PR #${link.ref.number} doesn't target ${branch}`;
  if (snapshot.baseRefGone) return `${branch}, the branch PR #${link.ref.number} goes into, was deleted`;
  if (!snapshot.headOid) return `PR #${link.ref.number} has no head commit yet`;
  if (task.review) {
    if (reviewIsInProgress(task.review, services.reviews.effectiveAutoReview(task.id))) {
      return "its local review is still going";
    }
    if (task.review.open.blocking + task.review.open.major > 0) {
      return "its local review left blocking or major findings open";
    }
  }
  const active = runs.filter(
    (r) =>
      !r.dryRun &&
      SAIL_ACTIVE_STATUSES.includes(r.status) &&
      (r.automation === SAIL_REVIEW_PRS || r.automation === SAIL_FIX_PRS),
  );
  if (active.length > 0) return "a review or fix of its PR is running";
  if (reviewPrsOn(services, task)) {
    // Every reviewer still in the loop must have reviewed this head and found nothing: one that failed or stopped
    // keeps it shut, so code never goes through unreviewed.
    const at = taskPrReviewsAtHead(services, task, runs, link);
    const several = at.reviewers.length > 1;
    const names = (list: typeof at.reviewers) =>
      list.map((r) => reviewerAtHeadLabel(r) ?? `reviewer ${r.slot.id}`).join(", ");
    // Neither a review nor a retry happens while it is paused, so what waits for one says that too.
    const paused = pausedItself(services, SAIL_REVIEW_PRS, task.projectId);
    const held = paused ? `. ${paused}` : "";
    if (several && at.stopped.length > 0) {
      return `Review PRs' ${names(at.stopped)} stopped at PR #${link.ref.number}'s head: retry its run${held}`;
    }
    if (!at.combined || at.stopped.length > 0) {
      return several && at.pending.length > 0
        ? `Review PRs hasn't reviewed PR #${link.ref.number} at its head yet (waiting on ${names(at.pending)})${held}`
        : `Review PRs hasn't reviewed PR #${link.ref.number} at its head yet${held}`;
    }
    // Findings and requests wait for different people, so each is counted by itself. A request holds whatever it was
    // rated: a review from before one always counted as blocking may have it below the threshold, with nothing actionable.
    const asks = at.combined.needsPerson;
    const open = at.combined.reviews.find((r) => r.actionable > 0);
    if (!open && asks.length > 0) return signOffReason(asks);
    if (open) {
      const toFix = at.combined.reviews.reduce((sum, r) => sum + pointsToFix(r), 0);
      if (toFix === 0 && asks.length > 0) return signOffReason(asks);
      // Signed off, but a review from before requests were counted may hide a finding behind one (withSignOffs).
      if (toFix === 0) {
        return `the review of PR #${link.ref.number} is from before a sign-off could settle it, so it needs a new commit, which is reviewed again, or a merge by hand`;
      }
      const found = `Review PRs found ${toFix} point(s) at or above ${open.threshold}`;
      return asks.length > 0 ? `${found}, and ${signOffReason(asks)}` : found;
    }
  } else {
    const uncovered = localReviewElsewhere(services, task, branch, snapshot.headOid);
    if (uncovered) return uncovered;
  }
  if (snapshot.reviewDecision === "changes_requested") return `a reviewer requested changes on PR #${link.ref.number}`;
  if (snapshot.checks !== "passing" && snapshot.checks !== "none") return `its checks are ${snapshot.checks}`;
  const until = checksWait(link, timing.now, timing.headSince);
  if (until !== null) {
    const none = `no checks have reported on PR #${link.ref.number} yet`;
    return until > timing.now
      ? `${none}; if none do, that counts as passing at ${clockTime(new Date(until).toISOString())}`
      : `${none}; if its next read finds none, that counts as passing`;
  }
  // A required check that hasn't reported keeps `checks` pending, but the branch's rules can't always be read, and
  // others than checks block a merge too. A required review is the other usual cause and is the reviewer's to give, not a check, so it's left to
  // GitHub's own refusal at merge time.
  if (snapshot.mergeState === "blocked" && snapshot.reviewDecision !== "review_required") {
    // Unresolved conversations are the usual rule a PR with green checks still trips over (a repository can require
    // every one resolved); naming them tells the user what to do, where "a rule" sends them looking.
    return snapshot.unresolvedThreads
      ? `${saysBlocked(link.ref.number)}: it has ${describeUnresolved(snapshot.unresolvedThreads)}, and the repository may require them resolved`
      : `${saysBlocked(link.ref.number)}: a required check or rule isn't met yet`;
  }
  if (snapshot.mergeable !== "mergeable") {
    return snapshot.mergeable === "conflicting"
      ? `PR #${link.ref.number} conflicts with ${branch}`
      : "GitHub hasn't said it merges cleanly yet";
  }
  // Checked as the target was set too, but the branch may have become another task's since.
  if (isNamedTarget(taskTarget(task))) {
    const other = services.tasks.taskOnBranch(branch, task.projectId);
    if (other) return `${branch} is the branch ${taskLabel(other)}'s own work is on, and that task is still open`;
  }
  return null;
}
