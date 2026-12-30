import {
  SAIL_REVIEW_PRS,
  prReviewsAtHead,
  resolvePrReviewers,
  reviewerLabel,
  signedOffOn,
  type SailRun,
  type PrReviewsAtHead,
  type ResolvedReviewer,
  type ReviewerAtHead,
  isNamedTarget,
  taskTarget,
  type ReviewedBase,
  type TargetFields,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import type { Services } from "../services/types.ts";

// Review PRs' reviewers of one task's PRs, read where the task is (its epic's setting, else its project's), for the
// review check, Fix PRs, the merge gate and Merge into epic alike. Looked up by key, so none of them imports the
// automation.

/** Review PRs' config where the task is, or null when the automation isn't registered. */
const reviewConfig = (services: Services, task: Pick<TaskSummary, "projectId" | "parent">) => {
  const automation = services.sail.automations().find((a) => a.key === SAIL_REVIEW_PRS);
  return automation ? services.sail.resolve(automation, task.projectId, task.parent?.id ?? null).config : null;
};

/** The reviewers the task's PRs get: Review PRs' own, or the task's `prReviewers`. */
export function taskPrReviewers(
  services: Services,
  task: Pick<TaskSummary, "projectId" | "parent" | "prReviewers">,
): ResolvedReviewer[] {
  return resolvePrReviewers(task, reviewConfig(services, task) ?? {});
}

type PrTaskLink = Extract<TaskLink, { kind: "pr" }>;

/** Where the PR goes now, for judging whether a review of it still holds. */
export const reviewedBase = (task: TargetFields, link: PrTaskLink): ReviewedBase => ({
  ref: link.snapshot?.baseRef,
  mustSay: isNamedTarget(taskTarget(task)),
});

/** The task's reviewers' verdicts on one PR link at its head, into its base. `runs` are the task's, newest first. */
export function taskPrReviewsAtHead(
  services: Services,
  task: Pick<TaskSummary, "projectId" | "parent" | "prReviewers" | "signOffs"> & TargetFields,
  runs: readonly SailRun[],
  link: PrTaskLink,
): PrReviewsAtHead {
  return prReviewsAtHead(
    runs,
    link.id,
    link.snapshot?.headOid,
    taskPrReviewers(services, task),
    reviewedBase(task, link),
    signedOffOn(task.signOffs, link.id),
  );
}

/**
 * What a reviewer at a head ran on, else what a pending one is set to run on; null when that isn't known, so the caller
 * names it by its slot. A tier or a custom model isn't resolved here, and a stopped run's model is only what it recorded.
 */
export function reviewerAtHeadLabel(at: ReviewerAtHead): string | null {
  const ran = reviewerLabel(at.review?.reviewer ?? at.stop?.reviewer);
  if (ran) return ran;
  const { model } = at.slot;
  return at.state === "pending" && typeof model === "object" && "provider" in model ? reviewerLabel(model) : null;
}
