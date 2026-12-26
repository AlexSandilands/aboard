import { describe, expect, it } from "vitest";
import { isNamedTarget, taskTarget } from "./delivery.ts";

const task = (over: Partial<Parameters<typeof taskTarget>[0]> = {}): Parameters<typeof taskTarget>[0] => ({
  kind: "task",
  manual: false,
  targetBranch: null,
  integrationBranch: null,
  integrationBranchAdopted: false,
  projectTargetBranch: null,
  ...over,
});
const epic = { integrationBranch: "epic/12-checkout" };
const adopted = { integrationBranch: "release/4", integrationBranchAdopted: true };
const project = { projectTargetBranch: "develop" };

describe("a task's target", () => {
  it.each([
    ["its own, above its epic's and its project's", { targetBranch: "hotfix", ...epic, ...project }, "hotfix", "task"],
    ["its own, naming the default branch", { targetBranch: "main", ...project }, "main", "task"],
    ["its epic's own branch, above its project's", { ...epic, ...project }, "epic/12-checkout", "epic"],
    ["the existing branch its epic uses", { ...adopted, ...project }, "release/4", "epic"],
    ["its project's", project, "develop", "project"],
    ["the repository's default, when nothing says otherwise", {}, null, "repository"],
    // From a server or a backup of before targets.
    [
      "the repository's default, for a task that says nothing of targets",
      { targetBranch: undefined, integrationBranchAdopted: undefined, projectTargetBranch: undefined },
      null,
      "repository",
    ],
    ["nothing for a manual task", { manual: true, ...project }, null, "repository"],
    [
      "nothing for an epic, whose tasks do the work",
      { kind: "epic" as const, ...epic, ...project },
      null,
      "repository",
    ],
  ] as const)("is %s", (_, over, branch, source) => {
    expect(taskTarget(task(over))).toMatchObject({ branch, source });
  });

  it("counts only the board's own epic branch as one it may make again", () => {
    expect(taskTarget(task(epic)).boardMade).toBe(true);
    for (const over of [adopted, project, { targetBranch: "epic/12-checkout" }]) {
      expect(taskTarget(task(over)).boardMade).toBe(false);
      expect(isNamedTarget(taskTarget(task(over)))).toBe(true);
    }
    expect(isNamedTarget(taskTarget(task(epic)))).toBe(false);
    expect(isNamedTarget(taskTarget(task()))).toBe(false);
  });
});
