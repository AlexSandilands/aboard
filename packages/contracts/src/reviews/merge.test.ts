import { describe, expect, it } from "vitest";
import type { PrSnapshot } from "../index.ts";
import { prMergeAction } from "../index.ts";

const snapshot = (overrides: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "open",
  title: "Add merge",
  checks: "passing",
  reviewDecision: "approved",
  mergeable: "mergeable",
  headRef: "feat/merge",
  updatedAt: null,
  autoMerge: null,
  mergeMethods: ["squash", "merge"],
  autoMergeAllowed: true,
  canMerge: true,
  headOid: "abc",
  ...overrides,
});

describe("prMergeAction", () => {
  it("follows the button order", () => {
    expect(prMergeAction("review", snapshot({ state: "merged" }))).toBeNull();
    expect(prMergeAction("review", snapshot({ state: "closed" }))).toBeNull();
    expect(prMergeAction("review", snapshot({ state: "draft" }))).toBeNull();
    expect(prMergeAction("review", snapshot({ mergeable: "conflicting", autoMerge: "squash" }))).toBeNull();
    expect(prMergeAction("review", snapshot({ autoMerge: "squash", checks: "pending" }))).toBe("armed");
    expect(prMergeAction("review", snapshot({ checks: "pending" }))).toBe("auto");
    expect(prMergeAction("review", snapshot({ checks: "failing" }))).toBe("auto");
    expect(prMergeAction("review", snapshot({ checks: "none" }))).toBe("merge");
    expect(prMergeAction("review", snapshot({ mergeable: "unknown" }))).toBe("merge");
  });
});
