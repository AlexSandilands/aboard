import { fieldTier } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AUTOMATIONS } from "./index.ts";

describe("the built-in catalogue", () => {
  it("flags the automations that need a repository, and only those", () => {
    expect(AUTOMATIONS.filter((a) => a.needsRepo).map((a) => a.key)).toEqual([
      "start_planned",
      "review_prs",
      "fix_prs",
      "merge_epic_prs",
      "task_sessions",
    ]);
  });

  it("lists every built-in under a group of its own, never the user's", () => {
    expect(AUTOMATIONS.filter((a) => !a.group || a.group === "yours").map((a) => a.key)).toEqual([]);
  });

  it("keeps the agent's runner, model, budget, timeout and T3 access under Advanced", () => {
    const runnerKeys = new Set(["runner", "modelChoice", "budgetUsd", "timeoutMinutes", "t3Access"]);
    const upFront = AUTOMATIONS.flatMap((a) =>
      a.fields.filter((f) => runnerKeys.has(f.key) && fieldTier(f) === "essential").map((f) => `${a.key}.${f.key}`),
    );
    expect(upFront).toEqual([]);
  });
});
