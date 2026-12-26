import type { ModelChoice } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  offersCount,
  editPrReviewers,
  type PrReviewerRows,
  prReviewerRows,
  type PrReviewersChange,
  prReviewersEdit,
  type PrReviewersEdit,
  prReviewersLabel,
  stepPrReviewersCount,
  switchPrReviewersMode,
} from "./prReviewers.logic";

const opus = { provider: "claude-code", model: "opus" } as const;
const sol = { provider: "codex", model: "gpt-6.1-sol" } as const;
const running = [
  { id: "default", model: opus, rounds: 3 },
  { id: "codex", model: sol, rounds: 1 },
];

describe("offersCount", () => {
  it("offers a number only when Review PRs lists more than one, or one is saved", () => {
    expect(offersCount(1, "follow")).toBe(false);
    expect(offersCount(2, "follow")).toBe(true);
    expect(offersCount(1, "count")).toBe(true);
  });
});

describe("switchPrReviewersMode", () => {
  it("starts from who reviews now, so switching alone changes nothing", () => {
    expect(switchPrReviewersMode("count", null, running)).toEqual({ count: 2 });
    expect(switchPrReviewersMode("models", null, running)).toEqual({ models: [opus, sol] });
    expect(switchPrReviewersMode("follow", { count: 3 }, running)).toBeNull();
  });

  it("keeps the value when the mode doesn't change", () => {
    expect(switchPrReviewersMode("count", { count: 3 }, running)).toEqual({ count: 3 });
  });
});

describe("stepPrReviewersCount", () => {
  it("stays between 1 and the reviewers listed", () => {
    expect(stepPrReviewersCount(2, 1, 3)).toEqual({ count: 3 });
    expect(stepPrReviewersCount(3, 1, 3)).toEqual({ count: 3 });
    expect(stepPrReviewersCount(1, -1, 3)).toEqual({ count: 1 });
  });
});

describe("changing the models", () => {
  const luna = { provider: "codex", model: "luna" } as const;
  const rows = (...models: ModelChoice[]) => prReviewerRows({ models });
  /** Makes changes one after another, each to the rows the ones before it left, and gives the edits. */
  const made = (start: PrReviewerRows, ...changes: PrReviewersChange[]) => {
    let shown = start;
    return changes.map((change) => {
      const edit = prReviewersEdit(change, shown);
      shown = editPrReviewers(shown, edit);
      return edit;
    });
  };
  const after = (start: PrReviewerRows, ...edits: PrReviewersEdit[]) => edits.reduce(editPrReviewers, start).value;

  it("sets, adds up to five and removes, keeping one", () => {
    const [opusOnly, both, full] = [rows(opus), rows(opus, sol), rows(opus, opus, opus, opus, opus)];
    expect(after(opusOnly, ...made(opusOnly, { kind: "set", index: 0, model: sol }))).toEqual({ models: [sol] });
    expect(after(both, ...made(both, { kind: "add", model: opus }))).toEqual({ models: [opus, sol, opus] });
    expect(after(full, ...made(full, { kind: "add", model: sol }))).toEqual(full.value);
    expect(after(both, ...made(both, { kind: "remove", index: 0 }))).toEqual({ models: [sol] });
    expect(after(opusOnly, ...made(opusOnly, { kind: "remove", index: 0 }))).toEqual({ models: [opus] });
  });

  it("changes the reviewer it was made to without the change before it, also when that made two the same", () => {
    const start = rows(opus, sol);
    const [, removed] = made(start, { kind: "set", index: 0, model: sol }, { kind: "remove", index: 0 });
    expect(after(start, removed!)).toEqual({ models: [sol] });
    const [, replaced] = made(start, { kind: "set", index: 0, model: sol }, { kind: "set", index: 0, model: luna });
    expect(after(start, replaced!)).toEqual({ models: [luna, sol] });
    const [, second] = made(rows(sol, sol), { kind: "remove", index: 0 }, { kind: "set", index: 0, model: luna });
    // Made to other rows than its own, there is nothing to change.
    expect(after(start, second!)).toEqual({ models: [opus, sol] });
    const [, unpicked] = made(start, { kind: "add", model: luna }, { kind: "remove", index: 2 });
    expect(after(start, unpicked!)).toEqual({ models: [opus, sol] });
  });

  it("keeps each reviewer's id when somebody else changes the list", () => {
    const start = rows(opus, sol, sol);
    const [a, b, c] = start.ids;
    expect(prReviewerRows({ models: [opus, sol, sol] }, start).ids).toEqual([a, b, c]);
    expect(prReviewerRows({ models: [sol, opus] }, start).ids).toEqual([b, a]);
    const { ids } = prReviewerRows({ models: [luna, opus, sol] }, start);
    expect(ids.slice(1)).toEqual([a, c]);
    expect(start.ids).not.toContain(ids[0]);
  });

  it("changes nothing in a task that follows Review PRs", () => {
    expect(editPrReviewers(prReviewerRows(null), { kind: "add", id: "x", model: sol }).value).toBeNull();
  });
});

describe("prReviewersLabel", () => {
  it("says how the task picks and how many review", () => {
    expect(prReviewersLabel("follow", 2, 3)).toBe("Follow Review PRs · 2");
    expect(prReviewersLabel("count", 3, 3)).toBe("3 of Review PRs' 3");
    expect(prReviewersLabel("models", 2, 3)).toBe("2 picked");
  });
});
