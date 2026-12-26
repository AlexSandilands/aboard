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

/**
 * A model in the list as it was shown: which of the equal ones it is, and its place. The list a change is saved to can
 * differ from the one it was made in, when a change before it was refused.
 */
export interface PickedModel {
  model: ModelChoice;
  nth: number;
  index: number;
  of: number;
}

const same = (a: ModelChoice, b: ModelChoice) => JSON.stringify(a) === JSON.stringify(b);

export const pickedAt = (models: readonly ModelChoice[], index: number): PickedModel => ({
  model: models[index]!,
  nth: models.slice(0, index).filter((m) => same(m, models[index]!)).length,
  index,
  of: models.length,
});

/** Where it is in the list now, -1 when it isn't. */
function placeOf({ model, nth, index, of }: PickedModel, models: readonly ModelChoice[]): number {
  const at = models.flatMap((m, i) => (same(m, model) ? [i] : []))[nth];
  // Its model was to be another one, which was refused: it is still the one in that place.
  return at ?? (models.length === of ? index : -1);
}

/** The value after setting, adding or removing one of its models. It keeps at least one, and one without any stays. */
export function changePrReviewerModels(
  current: TaskPrReviewers | null,
  change:
    | { kind: "set"; picked: PickedModel; model: ModelChoice }
    | { kind: "add"; model: ModelChoice }
    | { kind: "remove"; picked: PickedModel },
): TaskPrReviewers | null {
  if (!current || !("models" in current)) return current;
  const { models } = current;
  if (change.kind === "add") return { models: [...models, change.model].slice(0, MAX_PR_REVIEWERS) };
  const at = placeOf(change.picked, models);
  if (change.kind === "set") return { models: models.map((m, i) => (i === at ? change.model : m)) };
  return { models: models.length <= 1 ? models : models.filter((_, i) => i !== at) };
}

/** The trigger's text: "Follow Review PRs · 2", "3 of Review PRs' 3", "2 picked". */
export function prReviewersLabel(mode: PrReviewersMode, running: number, listed: number): string {
  if (mode === "follow") return `Follow Review PRs · ${running}`;
  if (mode === "count") return `${running} of Review PRs' ${listed}`;
  return `${running} picked`;
}
