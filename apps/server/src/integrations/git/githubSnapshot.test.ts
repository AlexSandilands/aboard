import { type PrSnapshot } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fakePr } from "../../test/fakeGithub.ts";
import { mapPrSnapshot, pollQuery } from "./githubSnapshot.ts";

const repo = {
  squashMergeAllowed: true,
  mergeCommitAllowed: true,
  rebaseMergeAllowed: false,
  autoMergeAllowed: true,
  viewerPermission: "WRITE",
};

const rollup = (...nodes: Array<Record<string, unknown>>) => ({
  nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }],
});
const checkRun = (status: string, conclusion: string) => ({ __typename: "CheckRun", name: "ci", status, conclusion });
const statusContext = (state: string) => ({ __typename: "StatusContext", context: "ci/legacy", state });
const required = <T extends object>(item: T) => ({ ...item, isRequired: true });
const optional = <T extends object>(item: T) => ({ ...item, isRequired: false });

describe("mapPrSnapshot", () => {
  it("maps state, draft, review, mergeable and the merge fields", () => {
    expect(mapPrSnapshot(fakePr({ commits: null, reviewDecision: null }), repo)).toEqual<PrSnapshot>({
      state: "open",
      title: "Add poller",
      checks: "none",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "feat/poller",
      baseRef: "main",
      updatedAt: "2026-10-01T10:00:00Z",
      autoMerge: null,
      mergeMethods: ["merge", "squash"],
      autoMergeAllowed: true,
      canMerge: true,
      headOid: "head-1",
      isCrossRepository: false,
      reviews: [],
      reviewComments: [],
      reviewThreads: [],
      unresolvedThreads: 0,
      conversationComments: [],
      headCommittedAt: null,
    });
    expect(mapPrSnapshot(fakePr({ isCrossRepository: true }), repo).isCrossRepository).toBe(true);
    expect(mapPrSnapshot(fakePr({ isDraft: true }), repo).state).toBe("draft");
    expect(mapPrSnapshot(fakePr({ state: "MERGED", isDraft: true }), repo).state).toBe("merged");
    expect(mapPrSnapshot(fakePr({ state: "CLOSED" }), repo).state).toBe("closed");
    expect(mapPrSnapshot(fakePr({ reviewDecision: "CHANGES_REQUESTED" }), repo).reviewDecision).toBe(
      "changes_requested",
    );
    expect(mapPrSnapshot(fakePr({ reviewDecision: "REVIEW_REQUIRED" }), repo).reviewDecision).toBe("review_required");
    expect(mapPrSnapshot(fakePr({ mergeable: "CONFLICTING" }), repo).mergeable).toBe("conflicting");
    expect(mapPrSnapshot(fakePr({ mergeable: "UNKNOWN" }), repo).mergeable).toBe("unknown");
    expect(mapPrSnapshot(fakePr({ headRefName: "" }), repo).headRef).toBeNull();
    expect(mapPrSnapshot(fakePr({ autoMergeRequest: { mergeMethod: "SQUASH" } }), repo).autoMerge).toBe("squash");
  });

  it("maps the repo's merge settings and the viewer's permission", () => {
    const all = { ...repo, rebaseMergeAllowed: true, viewerPermission: "MAINTAIN" };
    expect(mapPrSnapshot(fakePr(), all)).toMatchObject({ mergeMethods: ["merge", "squash", "rebase"], canMerge: true });
    expect(mapPrSnapshot(fakePr(), { ...repo, viewerPermission: "READ" }).canMerge).toBe(false);
    expect(mapPrSnapshot(fakePr(), { ...repo, viewerPermission: "TRIAGE" }).canMerge).toBe(false);
    expect(mapPrSnapshot(fakePr(), { ...repo, viewerPermission: null }).canMerge).toBe(false);
    expect(mapPrSnapshot(fakePr(), { ...repo, autoMergeAllowed: null }).autoMergeAllowed).toBe(false);
  });

  it.each([
    ["empty rollup", [], "none"],
    [
      "all checks green",
      [checkRun("COMPLETED", "SUCCESS"), checkRun("COMPLETED", "SKIPPED"), statusContext("SUCCESS")],
      "passing",
    ],
    ["neutral counts as passing", [checkRun("COMPLETED", "NEUTRAL")], "passing"],
    ["one in progress", [checkRun("COMPLETED", "SUCCESS"), checkRun("IN_PROGRESS", "")], "pending"],
    ["pending status context", [statusContext("PENDING")], "pending"],
    ["failure beats pending", [checkRun("IN_PROGRESS", ""), checkRun("COMPLETED", "FAILURE")], "failing"],
    ["timed out", [checkRun("COMPLETED", "TIMED_OUT")], "failing"],
    ["status context error", [checkRun("COMPLETED", "SUCCESS"), statusContext("ERROR")], "failing"],
  ] as const)("checks: %s", (_name, items, expected) => {
    expect(mapPrSnapshot(fakePr({ commits: rollup(...items) }), repo).checks).toBe(expected);
  });
});

describe("required checks", () => {
  const snapshot = (...items: Array<Record<string, unknown>>) =>
    mapPrSnapshot(fakePr({ commits: rollup(...items) }), repo);

  it("ignores optional checks once another is required, queued or failed, and counts them aside", () => {
    const queued = snapshot(required(checkRun("COMPLETED", "SUCCESS")), optional(checkRun("QUEUED", "")));
    expect(queued.checks).toBe("passing");
    expect(queued.optionalChecks).toEqual({ pending: 1, failing: 0 });
    const failed = snapshot(required(checkRun("COMPLETED", "SUCCESS")), optional(checkRun("COMPLETED", "FAILURE")));
    expect(failed.checks).toBe("passing");
    expect(failed.optionalChecks).toEqual({ pending: 0, failing: 1 });
  });

  it("is pending while a required status context is expected, and failing when a required check fails", () => {
    expect(snapshot(required(statusContext("EXPECTED")), optional(checkRun("COMPLETED", "SUCCESS"))).checks).toBe(
      "pending",
    );
    expect(snapshot(required(checkRun("IN_PROGRESS", "")), required(checkRun("COMPLETED", "FAILURE"))).checks).toBe(
      "failing",
    );
    expect(snapshot(required(checkRun("COMPLETED", "SUCCESS")), required(checkRun("IN_PROGRESS", ""))).checks).toBe(
      "pending",
    );
  });

  it("maps GitHub's merge state, and reads isRequired for the PR's own number", () => {
    expect(mapPrSnapshot(fakePr({ mergeStateStatus: "CLEAN" }), repo).mergeState).toBe("clean");
    expect(mapPrSnapshot(fakePr({ mergeStateStatus: "HAS_HOOKS" }), repo).mergeState).toBe("has_hooks");
    expect(mapPrSnapshot(fakePr({ mergeStateStatus: "SOMETHING_NEW" }), repo).mergeState).toBe("unknown");
    expect(mapPrSnapshot(fakePr(), repo)).not.toHaveProperty("mergeState");
    const { query } = pollQuery([4, 9]);
    expect(query).toContain("isRequired(pullRequestNumber: $n0)");
    expect(query).toContain("isRequired(pullRequestNumber: $n1)");
    expect(query).toContain("mergeStateStatus");
  });
});

describe("a check's newest run", () => {
  const run = (name: string, databaseId: number, conclusion: string, workflow: number | null = 1) => ({
    __typename: "CheckRun",
    name,
    databaseId,
    status: "COMPLETED",
    conclusion,
    checkSuite: { workflowRun: workflow === null ? null : { workflow: { databaseId: workflow } } },
  });
  const snapshot = (...items: Array<Record<string, unknown>>) =>
    mapPrSnapshot(fakePr({ commits: rollup(...items) }), repo);

  it("counts a superseded cancelled run as replaced by the newer successful one", () => {
    expect(
      snapshot(required(run("commitlint", 1, "CANCELLED")), required(run("commitlint", 2, "SUCCESS"))).checks,
    ).toBe("passing");
    // Order in the rollup doesn't matter: the highest id wins.
    expect(
      snapshot(required(run("commitlint", 2, "SUCCESS")), required(run("commitlint", 1, "CANCELLED"))).checks,
    ).toBe("passing");
  });

  it("fails when the newest run failed after an older success", () => {
    expect(snapshot(required(run("ci", 1, "SUCCESS")), required(run("ci", 2, "FAILURE"))).checks).toBe("failing");
  });

  it("counts a same-named job in another workflow separately", () => {
    expect(snapshot(required(run("build", 5, "SUCCESS", 1)), required(run("build", 3, "FAILURE", 2))).checks).toBe(
      "failing",
    );
  });

  it("tells workflowless runs apart by app", () => {
    const byApp = (name: string, databaseId: number, conclusion: string, app: number) => ({
      ...run(name, databaseId, conclusion, null),
      checkSuite: { app: { databaseId: app }, workflowRun: null },
    });
    expect(
      snapshot(required(byApp("build", 1, "FAILURE", 10)), required(byApp("build", 2, "SUCCESS", 20))).checks,
    ).toBe("failing");
    expect(
      snapshot(required(byApp("build", 1, "FAILURE", 10)), required(byApp("build", 2, "SUCCESS", 10))).checks,
    ).toBe("passing");
  });

  it("falls back to the name alone when a run has no workflow", () => {
    expect(snapshot(required(run("lint", 1, "FAILURE", null)), required(run("lint", 2, "SUCCESS", null))).checks).toBe(
      "passing",
    );
  });

  it("counts differently named checks each, and never drops unnamed runs or status contexts", () => {
    expect(snapshot(required(run("a", 1, "SUCCESS")), required(run("b", 2, "FAILURE"))).checks).toBe("failing");
    const unnamed = { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" };
    expect(snapshot(required(run("a", 1, "SUCCESS")), required(unnamed)).checks).toBe("failing");
    expect(snapshot(required(run("a", 1, "SUCCESS")), required(statusContext("FAILURE"))).checks).toBe("failing");
  });

  it("ignores whether a superseded run was required or optional", () => {
    const optionalOld = snapshot(required(run("ci", 2, "SUCCESS")), optional(run("ci", 1, "FAILURE")));
    expect(optionalOld.checks).toBe("passing");
    expect(optionalOld).not.toHaveProperty("optionalChecks");
    const requiredOld = snapshot(required(run("ci", 1, "CANCELLED")), optional(run("ci", 2, "SUCCESS")));
    expect(requiredOld.checks).toBe("passing");
    expect(requiredOld).not.toHaveProperty("optionalChecks");
  });
});
