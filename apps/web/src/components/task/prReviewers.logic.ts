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

/** A change to how a task picks its reviewers. An index is in the list as it shows at the click. */
export type PrReviewersChange =
  | { kind: "value"; value: TaskPrReviewers | null }
  | { kind: "add"; model: ModelChoice }
  | { kind: "set"; index: number; model: ModelChoice }
  | { kind: "remove"; index: number };

/**
 * The task's value, with an id for each model it lists. The server keeps none, and the same model can be there twice,
 * so while changes are being saved these are what tells which reviewer each one was made to.
 */
export interface PrReviewerRows {
  value: TaskPrReviewers | null;
  ids: readonly string[];
}

/** A change to the rows it was made to, so that it can be made again without another one before it. */
export type PrReviewersEdit =
  | { kind: "value"; rows: PrReviewerRows }
  | { kind: "add"; id: string; model: ModelChoice }
  | { kind: "set"; id: string; model: ModelChoice }
  | { kind: "remove"; id: string };

let made = 0;
const newId = () => `row${made++}`;

const modelsIn = (value: TaskPrReviewers | null): readonly ModelChoice[] =>
  value && "models" in value ? value.models : [];
const same = (a: ModelChoice | undefined, b: ModelChoice) => JSON.stringify(a) === JSON.stringify(b);

/** `value` with the ids its models have in `known`; one that isn't there (somebody else added it) gets its own. */
export function prReviewerRows(value: TaskPrReviewers | null, known?: PrReviewerRows): PrReviewerRows {
  const before = known ? modelsIn(known.value).map((model, i) => ({ model, id: known.ids[i]! })) : [];
  const models = modelsIn(value);
  // Those still in their place first, so that the one of two equal models that stayed keeps its id.
  const ids = models.map((model, i) => (same(before[i]?.model, model) ? before[i]!.id : null));
  return {
    value,
    ids: models.map((model, i) => {
      const id = ids[i] ?? before.find((row) => !ids.includes(row.id) && same(row.model, model))?.id ?? newId();
      ids[i] = id;
      return id;
    }),
  };
}

/** What a change is to the rows shown. */
export function prReviewersEdit(change: PrReviewersChange, { ids }: PrReviewerRows): PrReviewersEdit {
  if (change.kind === "value") return { kind: "value", rows: prReviewerRows(change.value) };
  if (change.kind === "add") return { ...change, id: newId() };
  const id = ids[change.index] ?? "";
  return change.kind === "set" ? { kind: "set", id, model: change.model } : { kind: "remove", id };
}

/** The rows after an edit: it keeps at least one model, and changes nothing where its row isn't. */
export function editPrReviewers(rows: PrReviewerRows, edit: PrReviewersEdit): PrReviewerRows {
  if (edit.kind === "value") return edit.rows;
  const { value, ids } = rows;
  if (!value || !("models" in value)) return rows;
  const { models } = value;
  if (edit.kind === "add") {
    if (models.length >= MAX_PR_REVIEWERS) return rows;
    return { value: { models: [...models, edit.model] }, ids: [...ids, edit.id] };
  }
  const at = ids.indexOf(edit.id);
  if (edit.kind === "set") return { value: { models: models.map((m, i) => (i === at ? edit.model : m)) }, ids };
  if (at < 0 || models.length <= 1) return rows;
  return { value: { models: models.filter((_, i) => i !== at) }, ids: ids.filter((_, i) => i !== at) };
}

/** The trigger's text: "Follow Review PRs · 2", "3 of Review PRs' 3", "2 picked". */
export function prReviewersLabel(mode: PrReviewersMode, running: number, listed: number): string {
  if (mode === "follow") return `Follow Review PRs · ${running}`;
  if (mode === "count") return `${running} of Review PRs' ${listed}`;
  return `${running} picked`;
}
