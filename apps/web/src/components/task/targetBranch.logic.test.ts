import type { ProjectBranches, TaskLink, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { branchChoices, followedTarget, prElsewhere, targetGone, targetLabel } from "./targetBranch.logic";

const levels = { targetBranch: "release/2", integrationBranch: "epic/7-checkout", projectTargetBranch: "develop" };

describe("targetLabel", () => {
  it("names the branch and the first level that sets it", () => {
    expect(targetLabel(levels)).toEqual({ branch: "release/2", from: "set on this task" });
    expect(targetLabel({ ...levels, targetBranch: null })).toEqual({
      branch: "epic/7-checkout",
      from: "its epic's branch",
    });
    expect(targetLabel({ projectTargetBranch: "develop" }).from).toBe("its project's default target");
    expect(targetLabel({})).toEqual({ branch: "Default branch", from: "of the repository" });
  });
});

describe("followedTarget", () => {
  it("says what the task goes into without a target of its own", () => {
    expect(followedTarget(levels)).toEqual({ label: "Follow the epic", detail: "epic/7-checkout" });
    expect(followedTarget({ targetBranch: "release/2", projectTargetBranch: "develop" })).toEqual({
      label: "Follow the project",
      detail: "develop",
    });
    expect(followedTarget({ targetBranch: "release/2" })).toEqual({ label: "No target", detail: "the default branch" });
  });
});

describe("branchChoices", () => {
  const found: ProjectBranches = { defaultBranch: "main", branches: ["develop", "main", "release/2"], more: false };
  const names = (query: string, chosen: string | null, over: Partial<ProjectBranches> = {}) =>
    branchChoices({ ...found, ...over }, query, { chosen }).map((row) => row.name);

  it("filters what the server found by what is typed now", () => {
    expect(names("REL", null)).toEqual(["release/2"]);
    expect(names("nope", "develop")).toEqual([]);
  });

  it("puts the chosen branch first, until something is searched", () => {
    expect(names("", "release/2")).toEqual(["release/2", "develop", "main"]);
    expect(names("e", "release/2")).toEqual(["develop", "release/2"]);
  });

  it("marks a chosen branch GitHub no longer has, but not one that only wasn't read", () => {
    expect(branchChoices(found, "", { chosen: "old" })[0]).toMatchObject({ name: "old", badge: "not on GitHub" });
    expect(branchChoices({ ...found, more: true }, "", { chosen: "old" })[0]).toMatchObject({
      name: "old",
      badge: null,
    });
  });

  it("offers the default branch only where it can be chosen", () => {
    const row = (noDefault?: string) =>
      branchChoices(found, "main", { chosen: null, ...(noDefault ? { noDefault } : {}) })[0];
    expect(row()).toMatchObject({ badge: "default", disabledReason: null });
    expect(row("Pick the other delivery")).toMatchObject({ disabledReason: "Pick the other delivery" });
  });
});

describe("a task's pull request", () => {
  const task = (snapshot: object, over: Partial<TaskSummary> = {}) => ({
    status: "review" as const,
    targetBranch: "develop",
    links: [
      {
        kind: "pr",
        ref: { number: 12 },
        snapshot: { state: "open", baseRef: "main", defaultBranch: "main", ...snapshot },
      },
    ] as unknown as TaskLink[],
    ...over,
  });

  it("finds the open pull request that goes into another branch", () => {
    expect(prElsewhere(task({}))).toEqual({ number: 12, base: "main", target: "develop" });
    expect(prElsewhere(task({ baseRef: "develop" }))).toBeNull();
    expect(prElsewhere(task({ baseRef: "develop" }, { targetBranch: null }))?.target).toBe("main");
  });

  it("says nothing about one that is merged, or whose base isn't known", () => {
    expect(prElsewhere(task({ state: "merged" }))).toBeNull();
    expect(prElsewhere(task({ baseRef: null }))).toBeNull();
    expect(prElsewhere(task({}, { status: "done" }))).toBeNull();
  });

  it("tells that the target was deleted, until another is picked", () => {
    const gone = { state: "closed", baseRef: "develop", baseRefGone: true };
    expect(targetGone(task(gone))).toBe("develop");
    expect(targetGone(task(gone, { targetBranch: "release/2" }))).toBeNull();
    expect(targetGone(task({ baseRef: "develop" }))).toBeNull();
    expect(targetGone(task(gone, { status: "done" }))).toBeNull();
    const again = [...task(gone).links, ...task({ baseRef: "develop" }).links];
    expect(targetGone(task(gone, { links: again }))).toBeNull();
  });
});
