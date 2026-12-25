import {
  RateLimitDeferralOutput,
  SAIL_ACTIVE_STATUSES,
  SAIL_MERGE_EPIC_PRS,
  type NotMerging,
  type SailModeSource,
  type SailRun,
  type TaskSummary,
  clockTime,
} from "@repo/contracts";
import { autoMergeVerdict } from "../../integrations/git/mergeTaskPr.ts";
import type { Services } from "../../services/types.ts";
import { awaitsApproval, headSeenSince, isPrLink, notMergeable, type PrLink } from "../mergeGate.ts";
import { mergeRuns, prsInto } from "./mergeEpicPrs.ts";
import { mainRuns } from "./mergeIntoMain.ts";

// Why a task flagged "merge it" isn't merging (docs/features/sail.md#why-merge-it-isnt-merging): the checks that Merge ready PRs
// makes, asked for one task, for the panel and get_task. It decides nothing about what merges.

const because = (reason: string, setting: NotMerging["setting"] = null): NotMerging => ({ reason, setting });
/** Sail won't merge it as it is: the user can by hand, or somebody does `orElse`. */
const byHand = (reason: string, orElse: string): NotMerging => ({ reason, setting: null, orElse });

/** The switch that keeps Merge ready PRs from merging the task, the widest first. */
function switchedOff(services: Services, task: TaskSummary, toMain: boolean): NotMerging | null {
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
    return because(`Into main is off${whose(resolved.configSource.intoMain)} in Merge ready PRs`, "merge_ready_prs");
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

function intoMain(services: Services, task: TaskSummary, open: readonly PrLink[], now: number): NotMerging | null {
  const verdict = autoMergeVerdict(services, task, now);
  // First what no switch would help with.
  if (verdict.kind === "yours") return because(verdict.reason);
  const link = verdict.link ?? open[0]!;
  const { baseRef, defaultBranch, headOid } = link.snapshot ?? {};
  if (baseRef && defaultBranch && baseRef !== defaultBranch) {
    return byHand(
      `PR #${link.ref.number} goes into ${baseRef}, and Sail only merges into ${defaultBranch}, the default branch`,
      "change its base",
    );
  }
  const off = switchedOff(services, task, true);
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
 * Why Merge ready PRs isn't merging a task the user flagged for auto-merge, or null when there is nothing to say: the
 * task isn't flagged, has no open pull request, or is about to merge.
 */
export function whyNotMerging(services: Services, task: TaskSummary, now: number): NotMerging | null {
  if (task.kind === "epic" || task.autoMerge !== true || task.archivedAt !== null) return null;
  const open = task.links.filter(
    (l): l is PrLink => isPrLink(l) && (l.snapshot?.state === "open" || l.snapshot?.state === "draft"),
  );
  if (open.length === 0) return null;
  return task.integrationBranch
    ? intoEpicBranch(services, task, task.integrationBranch, open, now)
    : intoMain(services, task, open, now);
}
