import type { ModelComparisonGroup, StatsModelComparison } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODELS_PREFS,
  formatModelMetric,
  groupKey,
  meanCost,
  parseModelsPrefs,
  phaseShares,
  planLabel,
  tierBands,
  tierLabel,
} from "./models.logic";

const phase = (meanCostUsd: number) => ({ meanCostUsd, models: [] });

function group(patch: Partial<ModelComparisonGroup> = {}): ModelComparisonGroup {
  return {
    tier: "standard",
    planModel: null,
    buildModel: "claude-sonnet-5-5",
    tasks: 6,
    medianCostUsd: 3,
    phases: { plan: phase(1), build: phase(2), review: phase(0.5), fixes: phase(0.25), other: phase(0.25) },
    inProgressToDoneMs: 42 * 60_000,
    reviewRoundsPerTask: 1.25,
    seriousFindingsPerTask: 0.5,
    sentBackShare: 0.19,
    fixAttemptsPerTask: 0.8,
    ...patch,
  };
}

const models = (
  byBuild: ModelComparisonGroup[],
  byPlanAndBuild: ModelComparisonGroup[] = [],
): StatsModelComparison => ({
  byBuild,
  byPlanAndBuild,
  skipped: 0,
});

describe("parseModelsPrefs", () => {
  it("falls back to the defaults for missing, broken or unknown values", () => {
    expect(parseModelsPrefs(null)).toEqual(DEFAULT_MODELS_PREFS);
    expect(parseModelsPrefs("{oops")).toEqual(DEFAULT_MODELS_PREFS);
    expect(parseModelsPrefs(JSON.stringify({ grouping: "tier", metric: "speed" }))).toEqual(DEFAULT_MODELS_PREFS);
  });

  it("keeps a stored grouping and metric", () => {
    expect(parseModelsPrefs(JSON.stringify({ grouping: "pair", metric: "sentBack" }))).toEqual({
      grouping: "pair",
      metric: "sentBack",
    });
  });
});

describe("formatModelMetric", () => {
  it("writes each metric in its own unit", () => {
    const g = group();
    expect(formatModelMetric(g, "inProgressToDone")).toBe("42m");
    expect(formatModelMetric(g, "reviewRounds")).toBe("1.3");
    expect(formatModelMetric(g, "seriousFindings")).toBe("0.5");
    expect(formatModelMetric(g, "sentBack")).toBe("19%");
    expect(formatModelMetric(g, "fixAttempts")).toBe("0.8");
    expect(formatModelMetric(group({ inProgressToDoneMs: null }), "inProgressToDone")).toBe("–");
  });
});

describe("phase costs", () => {
  it("adds every phase into the mean, and leaves other out of the bar", () => {
    const g = group();
    expect(meanCost(g)).toBe(4);
    expect(phaseShares(g)).toEqual({ plan: 0.25, build: 0.5, review: 0.125, fixes: 0.0625 });
  });

  it("gives an unpriced group empty shares", () => {
    const zero = phase(0);
    const g = group({ phases: { plan: zero, build: zero, review: zero, fixes: zero, other: zero } });
    expect(phaseShares(g)).toEqual({ plan: 0, build: 0, review: 0, fixes: 0 });
  });
});

describe("tierBands", () => {
  it("bands the groups by tier in the API's order and flags a band of mostly few-task groups", () => {
    const light = group({ tier: "light", tasks: 9 });
    const std1 = group({ tasks: 21 });
    const std2 = group({ buildModel: "claude-opus-5-5", tasks: 3 });
    const deep1 = group({ tier: "deep", tasks: 11 });
    const deep2 = group({ tier: "deep", buildModel: "a", tasks: 3 });
    const deep3 = group({ tier: "deep", buildModel: "b", tasks: 2 });
    const none = group({ tier: null, tasks: 1 });
    const bands = tierBands(models([light, std1, std2, deep1, deep2, deep3, none]), "build");
    expect(bands.map((b) => [b.label, b.groups.length, b.mostlyFew])).toEqual([
      ["Light tier", 1, false],
      ["Standard tier", 2, false],
      ["Deep tier", 3, true],
      ["No tier suggested", 1, true],
    ]);
  });

  it("reads the pair grouping for pairs", () => {
    const pair = group({ planModel: "claude-opus-5-5" });
    expect(tierBands(models([group()], [pair]), "pair")[0]!.groups).toEqual([pair]);
  });
});

describe("tierLabel and groupKey", () => {
  it("titles tiers and keys groups by tier and models", () => {
    expect(tierLabel("deep")).toBe("Deep tier");
    expect(tierLabel(null)).toBe("No tier suggested");
    expect(groupKey(group({ planModel: "x" }))).toBe("standard|x|claude-sonnet-5-5");
    expect(groupKey(group({ tier: null, buildModel: null }))).toBe("||");
  });
});

describe("planLabel", () => {
  it("tells no planning from planning by an unnamed model", () => {
    expect(planLabel(group({ planModel: "claude-opus-5-5" }))).toBe("claude-opus-5-5");
    expect(planLabel(group())).toBe("Unknown model");
    const zero = phase(0);
    expect(planLabel(group({ phases: { plan: zero, build: phase(2), review: zero, fixes: zero, other: zero } }))).toBe(
      "No planning",
    );
  });
});
