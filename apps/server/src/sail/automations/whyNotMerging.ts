import {
  RateLimitDeferralOutput,
  SAIL_ACTIVE_STATUSES,
  SAIL_MERGE_EPIC_PRS,
  type NotMerging,
  type SailModeSource,
  type SailRun,
  type TaskSummary,
  clockTime,
  taskTarget,
} from "@repo/contracts";
import { autoMergeVerdict } from "../../integrations/git/mergeTaskPr.ts";
import type { Services } from "../../services/types.ts";
import { awaitsApproval, headSeenSince, inOtherRepository, isPrLink, notMergeable, type PrLink } from "../mergeGate.ts";
import { mergeRuns, prsInto } from "./mergeEpicPrs.ts";
import { mainRuns } from "./mergeIntoMain.ts";

// Why a task flagged "merge it" isn't merging (docs/features/sail.md#why-merge-it-isnt-merging): the checks that Merge ready PRs
// makes, asked for one task, for the panel and get_task. It decides nothing about what merges.

const because = (reason: string, setting: NotMerging["setting"] = null): NotMerging => ({ reason, setting });
/** Sail won't merge it as it is: the user can by hand, or somebody does `orElse`. */
const byHand = (reason: string, orElse: string): NotMerging => ({ reason, setting: null, orElse });

/**
 * The switch that keeps Merge ready PRs from merging the task, the widest first. `toMain`: it goes into the default
 * branch, which needs Into main too; a string says why that is so where the task's own target doesn't make it plain.
 */
function switchedOff(services: Services, task: TaskSummary, toMain: boolean | string): NotMerging | null {
  if (services.sail.status().paused) return because("Sail is paused", "pause_sail");
  const automation = services.sail.automations().find((a) => a.key === SAIL_MERGE_EPIC_PRS);
  if (!automation) return null;
  const resolved = services.sail.resolve(automation, task.projectId, task.parent?.id ?? null);
  // Whose own setting it is, so the user knows which to change: it wins over the one for all projects, whatever that says.
  const whose = (source: SailModeSource | undefined) =>
    source === "project" ? " for this project" : source === "epic" ? " for its epic" : "";
  if (!resolved.enabled) return because(`Merge ready PRs is off${whose(resolved.source)}`, "merge_ready_prs");
  if (services.sail.isAutoPaused(automation.key, task.projectId)) {
    return because("Merge ready PRs paused itself in this project after failing several times", "merge_ready_prs");
  }
  if (toMain && resolved.config?.intoMain !== true) {
    const why = typeof toMain === "string" ? `, and ${toMain}` : "";
    return because(
      `Into main is off${whose(resolved.configSource.intoMain)} in Merge ready PRs${why}`,
      "merge_ready_prs",
    );
  }
  if (resolved.preview) {
    return because(`Merge ready PRs is in Preview${whose(resolved.source)}, so it merges nothing`, "merge_ready_prs");
  }
  return null;
}

/** What earlier merge runs at the PR's head leave to wait for, on a PR that is otherwise ready. */
function afterTries(link: PrLink, runs: readonly SailRun[], key: string): NotMerging | null {
  if (awaitsApproval(link, runs, SAIL_MERGE_EPIC_PRS, key)) return because("it still needs an approving review");
  const atHead = runs.filter(
    (r) =>
      r.automation === SAIL_MERGE_EPIC_PRS && !r.dryRun && (r.dedupeKey === key || r.dedupeKey.startsWith(`${key}:`)),
  );
  // The engine releases it at `retryAt` and tries again by itself (rateLimitDeferral), so there is nothing to do by hand.
  const limited = atHead.find((r) => r.deferred === "rate_limited");
  if (limited) {
    const until = RateLimitDeferralOutput.safeParse(limited.output).data;
    return because(
      `the API rate limit${until ? ` on ${until.rateLimitedHost}` : ""} ran out, and Sail tries again by itself ${until ? `at ${clockTime(until.retryAt)}` : "soon"}`,
    );
  }
  const gaveUp = atHead.some(
    (r) => !SAIL_ACTIVE_STATUSES.includes(r.status) && r.status !== "succeeded" && r.output?.retry !== true,
  );
  return gaveUp
    ? byHand(`Sail tried to merge PR #${link.ref.number} at its latest commit and couldn't`, "push a fix")
    : null;
}

/** A task whose work goes into its target branch, or with none into the default one, by Merge ready PRs outside epics. */
function intoTarget(services: Services, task: TaskSummary, open: readonly PrLink[], now: number): NotMerging | null {
  const verdict = autoMergeVerdict(services, task, now);
  // First what no switch would help with.
  if (verdict.kind === "yours") return because(verdict.reason);
  const link = verdict.link ?? open[0]!;
  const { baseRef, defaultBranch, headOid } = link.snapshot ?? {};
  const { branch } = taskTarget(task);
  // A PR into another branch than a named target is the verdict's to say, above.
  if (!branch && baseRef && defaultBranch && baseRef !== defaultBranch) {
    return byHand(
      `PR #${link.ref.number} goes into ${baseRef}, and Sail only merges into ${defaultBranch}, the default branch`,
      "change its base",
    );
  }
  const toDefault = !branch
    ? true
    : !defaultBranch
      ? `the board hasn't read yet whether ${branch} is the default branch`
      : branch === defaultBranch && `${branch} is the default branch`;
  const off = switchedOff(services, task, toDefault);
  if (off) return off;
  if (verdict.kind === "wait") return because(verdict.reason);
  const runs = services.sail.runsForTask(task.id, 200);
  return afterTries(link, runs, mainRuns(runs, link.id, headOid!).key);
}

function intoEpicBranch(
  services: Services,
  task: TaskSummary,
  branch: string,
  open: readonly PrLink[],
  now: number,
): NotMerging | null {
  const into = prsInto(task, branch).filter((l) => open.includes(l));
  if (into.length === 0) {
    const link = open[0]!;
    return because(
      link.snapshot?.isCrossRepository
        ? `PR #${link.ref.number} comes from a fork, and Sail only merges branches from the repository itself`
        : `PR #${link.ref.number} goes into ${link.snapshot?.baseRef ?? "another branch"}, but its epic delivers through ${branch}. Change its base to that`,
    );
  }
  const off = switchedOff(services, task, false);
  if (off) return off;
  const runs = services.sail.runsForTask(task.id, 200);
  const changes = services.links.prChanges(into.map((l) => l.id));
  const reasons = into.map((link) => {
    const timing = { now, headSince: headSeenSince(link, changes.get(link.id)) };
    const reason = notMergeable(services, task, link, branch, runs, timing);
    return reason === null
      ? afterTries(link, runs, mergeRuns(runs, link.id, link.snapshot!.headOid!).key)
      : because(reason);
  });
  // One that can merge is merging.
  return reasons.includes(null) ? null : reasons[0]!;
}

/**
 * Its only pull requests are closed, one of them because the branch it went into was deleted (the host closes it then):
 * nothing merges until there is a new one.
 */
function baseDeleted(task: TaskSummary): NotMerging | null {
  const prs = task.links.filter(isPrLink);
  if (prs.some((l) => l.snapshot?.state !== "closed")) return null;
  // Of a branch the task no longer goes into, it says nothing that helps.
  const link = prs.find((l) => l.snapshot?.baseRefGone && l.snapshot.baseRef === taskTarget(task).branch);
  if (!link) return null;
  return because(
    `PR #${link.ref.number} was closed, as ${link.snapshot?.baseRef}, which it went into, was deleted. ` +
      "Choose another target branch, or make that one again and open a new pull request",
  );
}

/**
 * Why Merge ready PRs isn't merging a task the user flagged for auto-merge, or null when there is nothing to say: the
 * task isn't flagged, is done, has no pull request to merge, or is about to merge. Into an epic's branch a task merges
 * with no flag, so one whose pull request never will as it stands, being another repository's, says that too.
 */
export function whyNotMerging(services: Services, task: TaskSummary, now: number): NotMerging | null {
  if (task.kind === "epic" || task.archivedAt !== null) return null;
  const target = taskTarget(task);
  const open = task.links.filter(
    (l): l is PrLink => isPrLink(l) && (l.snapshot?.state === "open" || l.snapshot?.state === "draft"),
  );
  if (task.autoMerge !== true) {
    if (target.source !== "epic" || task.status !== "review") return null;
    const elsewhere = open.map((link) => inOtherRepository(services, task, link));
    return elsewhere.includes(null) || !elsewhere[0] ? null : because(elsewhere[0]);
  }
  if (open.length === 0) return task.status === "done" ? null : baseDeleted(task);
  return target.source === "epic" && target.branch
    ? intoEpicBranch(services, task, target.branch, open, now)
    : intoTarget(services, task, open, now);
}
