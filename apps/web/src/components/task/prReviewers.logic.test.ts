import type { ModelChoice, TaskPrReviewers } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  offersCount,
  pickedAt,
  changePrReviewerModels,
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

describe("changePrReviewerModels", () => {
  const luna = { provider: "codex", model: "luna" } as const;
  const change = (models: ModelChoice[], ...args: Parameters<typeof changePrReviewerModels>[1][]) =>
    args.reduce<TaskPrReviewers | null>(changePrReviewerModels, { models });

  it("sets, adds up to five and removes, keeping one", () => {
    expect(change([opus], { kind: "set", picked: pickedAt([opus], 0), model: sol })).toEqual({ models: [sol] });
    expect(change([opus, opus, opus, opus, opus], { kind: "add", model: sol })).toEqual({
      models: [opus, opus, opus, opus, opus],
    });
    expect(change([opus, sol], { kind: "remove", picked: pickedAt([opus, sol], 0) })).toEqual({ models: [sol] });
    expect(change([opus], { kind: "remove", picked: pickedAt([opus], 0) })).toEqual({ models: [opus] });
  });

  it("finds the reviewer it was made on in a list that differs from the one shown", () => {
    // Taking the first one off was refused.
    expect(change([opus, sol, opus], { kind: "set", picked: pickedAt([sol, opus], 0), model: luna })).toEqual({
      models: [opus, luna, opus],
    });
    // Its own change to another model was.
    expect(change([opus, sol], { kind: "set", picked: pickedAt([opus, luna], 1), model: opus })).toEqual({
      models: [opus, opus],
    });
    // Adding it was, so there is nothing to change.
    expect(change([opus], { kind: "remove", picked: pickedAt([opus, luna], 1) })).toEqual({ models: [opus] });
    expect(changePrReviewerModels(null, { kind: "add", model: sol })).toBeNull();
  });
});

describe("prReviewersLabel", () => {
  it("says how the task picks and how many review", () => {
    expect(prReviewersLabel("follow", 2, 3)).toBe("Follow Review PRs · 2");
    expect(prReviewersLabel("count", 3, 3)).toBe("3 of Review PRs' 3");
    expect(prReviewersLabel("models", 2, 3)).toBe("2 picked");
  });
});
