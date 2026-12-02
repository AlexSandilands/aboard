import { describe, expect, it } from "vitest";
import {
  changeReviewers,
  newReviewerId,
  reviewerRows,
  reviewersPerPr,
  reviewersSummary,
  roundsOptions,
} from "./reviewers.logic";

const opus = { provider: "claude-code", model: "opus" } as const;
const sol = { provider: "codex", model: "gpt-6.1-sol" } as const;

describe("reviewerRows", () => {
  it("shows the default reviewer on the Model field when none are listed", () => {
    expect(reviewerRows(undefined, { tier: "deep" })).toEqual([
      { id: "default", model: { tier: "deep" }, rounds: null },
    ]);
    expect(reviewerRows([], undefined)).toEqual([{ id: "default", model: "inherit", rounds: null }]);
  });

  it("keeps the listed ones in order, dropping invalid and repeated entries", () => {
    const rows = reviewerRows(
      [
        { id: "default", model: opus, rounds: null },
        { id: "Bad id", model: opus, rounds: null },
        { id: "codex", model: sol, rounds: 1 },
        { id: "codex", model: opus, rounds: 2 },
      ],
      undefined,
    );
    expect(rows.map((r) => r.id)).toEqual(["default", "codex"]);
    expect(rows[1]!.rounds).toBe(1);
  });
});

describe("changeReviewers", () => {
  const rows = reviewerRows(
    [
      { id: "default", model: opus, rounds: null },
      { id: "codex", model: sol, rounds: 1 },
      { id: "r3", model: "inherit", rounds: null },
    ],
    undefined,
  );

  it("adds at the end, up to the most", () => {
    const added = changeReviewers(rows, { kind: "add", model: sol, id: "r4" }, 5);
    expect(added.at(-1)).toEqual({ id: "r4", model: sol, rounds: null });
    expect(changeReviewers(rows, { kind: "add", model: sol }, 3)).toHaveLength(3);
  });

  it("removes, but never the last one", () => {
    expect(changeReviewers(rows, { kind: "remove", id: "codex" }, 5).map((r) => r.id)).toEqual(["default", "r3"]);
    const one = rows.slice(0, 1);
    expect(changeReviewers(one, { kind: "remove", id: "default" }, 5)).toEqual(one);
  });

  it("moves one to where another was", () => {
    expect(changeReviewers(rows, { kind: "move", id: "r3", overId: "default" }, 5).map((r) => r.id)).toEqual([
      "r3",
      "default",
      "codex",
    ]);
    expect(changeReviewers(rows, { kind: "move", id: "default", overId: "codex" }, 5).map((r) => r.id)).toEqual([
      "codex",
      "default",
      "r3",
    ]);
  });

  it("sets a model or rounds on one reviewer only", () => {
    const next = changeReviewers(rows, { kind: "rounds", id: "r3", rounds: 2 }, 5);
    expect(next.map((r) => r.rounds)).toEqual([null, 1, 2]);
    expect(changeReviewers(rows, { kind: "model", id: "default", model: sol }, 5)[0]!.model).toEqual(sol);
  });
});

describe("newReviewerId", () => {
  it("makes a valid id that no reviewer has", () => {
    const values = [0, 0, 0.5];
    const id = newReviewerId([{ id: "r00000", model: "inherit", rounds: null }], () => values.shift()!);
    expect(id).toMatch(/^r[0-9a-z]{5}$/);
    expect(id).not.toBe("r00000");
  });
});

describe("reviewers per PR", () => {
  it("caps the count at the list and says how many review every PR", () => {
    expect(reviewersPerPr(4, 3)).toBe(3);
    expect(reviewersPerPr(undefined, 3)).toBe(1);
    expect(reviewersSummary(2, 3)).toBe("2 of 3 review every task PR");
    expect(reviewersSummary(1, 1)).toBe("Reviews every task PR");
  });

  it("offers the automation's rounds first", () => {
    const options = roundsOptions(3);
    expect(options[0]).toEqual({ value: "default", label: "Review PRs' (3)" });
    expect(options).toHaveLength(11);
  });
});
