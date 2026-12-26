import {
  DEFAULT_REVIEWER_SLOT,
  INHERIT,
  parseModelChoice,
  PrReviewerSlot,
  type ModelChoice,
  type SailConfig,
  type SailField,
} from "@repo/contracts";

/**
 * The reviewers Review PRs' Reviewers table shows, in order. An empty or unset list is the one reviewer the automation
 * runs then: the default slot, on its Model field. Invalid and repeated entries are dropped, as the server drops them.
 */
export function reviewerRows(value: unknown, modelChoice: unknown): PrReviewerSlot[] {
  const rows: PrReviewerSlot[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const slot = PrReviewerSlot.safeParse(raw);
    if (slot.success && !rows.some((r) => r.id === slot.data.id)) rows.push(slot.data);
  }
  if (rows.length > 0) return rows;
  return [{ id: DEFAULT_REVIEWER_SLOT, model: parseModelChoice(modelChoice) ?? INHERIT, rounds: null }];
}

/**
 * An id for a new reviewer. Ids go into each review's dedupe key, so a new reviewer must not take a removed one's
 * (it would inherit that reviewer's rounds on an open PR): a random suffix keeps them apart.
 */
export function newReviewerId(rows: readonly PrReviewerSlot[], random: () => number = Math.random): string {
  for (;;) {
    const id = `r${Math.floor(random() * 36 ** 5)
      .toString(36)
      .padStart(5, "0")}`;
    if (!rows.some((r) => r.id === id)) return id;
  }
}

export type ReviewersChange =
  | { kind: "add"; model: ModelChoice; id: string }
  | { kind: "remove"; id: string }
  | { kind: "move"; id: string; overId: string }
  | { kind: "model"; id: string; model: ModelChoice }
  | { kind: "rounds"; id: string; rounds: number | null };

/** The list after one change. The last reviewer can't be removed: an empty list would put the default one back. */
export function changeReviewers(
  rows: readonly PrReviewerSlot[],
  change: ReviewersChange,
  max: number,
): PrReviewerSlot[] {
  switch (change.kind) {
    case "add":
      if (rows.length >= max) return [...rows];
      return [...rows, { id: change.id, model: change.model, rounds: null }];
    case "remove":
      return rows.length <= 1 ? [...rows] : rows.filter((r) => r.id !== change.id);
    case "move": {
      const from = rows.findIndex((r) => r.id === change.id);
      const to = rows.findIndex((r) => r.id === change.overId);
      if (from < 0 || to < 0 || from === to) return [...rows];
      const next = [...rows];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      return next;
    }
    case "model":
      return rows.map((r) => (r.id === change.id ? { ...r, model: change.model } : r));
    case "rounds":
      return rows.map((r) => (r.id === change.id ? { ...r, rounds: change.rounds } : r));
  }
}

/** The list after one change to it in the config that applies: a list that isn't set starts as the one it runs. */
export const changedReviewers = (
  config: SailConfig,
  field: Pick<Extract<SailField, { kind: "reviewers" }>, "key" | "modelKey" | "max">,
  change: ReviewersChange,
): PrReviewerSlot[] => changeReviewers(reviewerRows(config[field.key], config[field.modelKey]), change, field.max);

/** How many reviewers review every task PR: Reviewers per PR, capped at the list. */
export function reviewersPerPr(count: unknown, rows: number): number {
  const n = typeof count === "number" && Number.isInteger(count) && count >= 1 ? count : 1;
  return Math.min(n, rows);
}

/** The line under the table: "2 of 3 review every task PR". */
export function reviewersSummary(count: unknown, rows: number): string {
  const n = reviewersPerPr(count, rows);
  if (rows === 1) return "Reviews every task PR";
  return `${n} of ${rows} review every task PR`;
}

/** A Rounds cell's options: the automation's own rounds, then 1 to `max`. */
export function roundsOptions(base: number, max = 10): Array<{ value: string; label: string }> {
  return [
    { value: "default", label: `Review PRs' (${base})` },
    ...Array.from({ length: max }, (_, i) => ({
      value: String(i + 1),
      label: i === 0 ? "1 · first only" : String(i + 1),
    })),
  ];
}
