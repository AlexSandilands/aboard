import { describe, expect, it } from "vitest";
import {
  offersCount,
  changePrReviewerModels,
  prReviewersLabel,
  prReviewersMode,
  stepPrReviewersCount,
  switchPrReviewersMode,
} from "./prReviewers.logic";

const opus = { provider: "claude-code", model: "opus" } as const;
const sol = { provider: "codex", model: "gpt-6.1-sol" } as const;
const running = [
  { id: "default", model: opus, rounds: 3 },
  { id: "codex", model: sol, rounds: 1 },
];

describe("prReviewersMode", () => {
  it("reads null as following Review PRs", () => {
    expect(prReviewersMode(null)).toBe("follow");
    expect(prReviewersMode({ count: 2 })).toBe("count");
    expect(prReviewersMode({ models: [opus] })).toBe("models");
  });
});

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
  it("sets, adds up to five and removes, keeping one", () => {
    expect(changePrReviewerModels([opus], { kind: "set", index: 0, model: sol })).toEqual({ models: [sol] });
    expect(changePrReviewerModels([opus, opus, opus, opus, opus], { kind: "add", model: sol }).models).toHaveLength(5);
    expect(changePrReviewerModels([opus, sol], { kind: "remove", index: 0 })).toEqual({ models: [sol] });
    expect(changePrReviewerModels([opus], { kind: "remove", index: 0 })).toEqual({ models: [opus] });
  });
});

describe("prReviewersLabel", () => {
  it("says how the task picks and how many review", () => {
    expect(prReviewersLabel("follow", 2, 3)).toBe("Follow Review PRs · 2");
    expect(prReviewersLabel("count", 3, 3)).toBe("3 of Review PRs' 3");
    expect(prReviewersLabel("models", 2, 3)).toBe("2 picked");
  });
});
