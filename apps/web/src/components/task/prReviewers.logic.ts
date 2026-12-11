import { MAX_PR_REVIEWERS, type ModelChoice, type ResolvedReviewer, type TaskPrReviewers } from "@repo/contracts";

/** How a task picks its PR reviewers: Review PRs' own, a number of Review PRs' list, or its own models. */
export type PrReviewersMode = "follow" | "count" | "models";

export function prReviewersMode(value: TaskPrReviewers | null | undefined): PrReviewersMode {
  if (!value) return "follow";
  return "count" in value ? "count" : "models";
}

/**
 * Whether the menu offers "A number of them": only when Review PRs lists more than one reviewer, since a number of one
 * is Follow. A count saved before stays offered, so it can be seen and changed.
 */
export const offersCount = (listed: number, mode: PrReviewersMode): boolean => listed > 1 || mode === "count";

/**
 * The task's value after switching how it picks. A number starts at what it runs now, models start as the reviewers
 * it runs now, so switching alone changes nothing about who reviews.
 */
export function switchPrReviewersMode(
  mode: PrReviewersMode,
  current: TaskPrReviewers | null | undefined,
  running: readonly ResolvedReviewer[],
): TaskPrReviewers | null {
  if (mode === prReviewersMode(current)) return current ?? null;
  if (mode === "follow") return null;
  if (mode === "count") return { count: Math.max(1, Math.min(running.length, MAX_PR_REVIEWERS)) };
  return { models: running.slice(0, MAX_PR_REVIEWERS).map((r) => r.model) };
}

/** A task's count one more or one less, kept between 1 and the reviewers Review PRs lists. */
export function stepPrReviewersCount(count: number, delta: number, listed: number): TaskPrReviewers {
  return { count: Math.max(1, Math.min(count + delta, Math.max(1, Math.min(listed, MAX_PR_REVIEWERS)))) };
}

/** The models list after setting, adding or removing one. It keeps at least one model. */
export function changePrReviewerModels(
  models: readonly ModelChoice[],
  change:
    | { kind: "set"; index: number; model: ModelChoice }
    | { kind: "add"; model: ModelChoice }
    | { kind: "remove"; index: number },
): { models: ModelChoice[] } {
  if (change.kind === "set") return { models: models.map((m, i) => (i === change.index ? change.model : m)) };
  if (change.kind === "add") return { models: [...models, change.model].slice(0, MAX_PR_REVIEWERS) };
  return { models: models.length <= 1 ? [...models] : models.filter((_, i) => i !== change.index) };
}

/** The trigger's text: "Follow Review PRs · 2", "3 of Review PRs' 3", "2 picked". */
export function prReviewersLabel(mode: PrReviewersMode, running: number, listed: number): string {
  if (mode === "follow") return `Follow Review PRs · ${running}`;
  if (mode === "count") return `${running} of Review PRs' ${listed}`;
  return `${running} picked`;
}
