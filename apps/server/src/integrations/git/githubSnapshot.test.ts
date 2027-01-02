import { type PrSnapshot } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fakePr } from "../../test/fakeGithub.ts";
import { mapRepoPrChecks } from "./githubRepoPrs.ts";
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
    ["stale", [checkRun("COMPLETED", "STALE")], "failing"],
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
    const stale = snapshot(required(checkRun("COMPLETED", "SUCCESS")), optional(checkRun("COMPLETED", "STALE")));
    expect(stale.checks).toBe("passing");
    expect(stale.optionalChecks).toEqual({ pending: 0, failing: 1 });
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

// The board's own PRs and other people's (githubRepoPrs.ts) are judged apart, and have to come to the same verdict.
describe("the verdict on a head whose checks ran more than once", () => {
  type Check = Record<string, unknown>;
  /** One run of a check: a newer run has a higher `id`. `app` only: a run outside any workflow. */
  const run = (id: number, conclusion: string, over: { name?: string; workflow?: number; app?: number } = {}) => ({
    __typename: "CheckRun",
    kind: "CheckRun",
    name: over.name ?? "ci",
    databaseId: id,
    status: conclusion ? "COMPLETED" : "IN_PROGRESS",
    conclusion,
    checkSuite: {
      app: { databaseId: over.app ?? 1 },
      workflowRun: over.app === undefined ? { workflow: { databaseId: over.workflow ?? 1 } } : null,
    },
  });
  const unnamed = { kind: "CheckRun", databaseId: 9, status: "COMPLETED", conclusion: "FAILURE" };
  const status = (state: string) => ({ ...statusContext(state), kind: "StatusContext" });

  const verdicts = (checks: Check[]) => {
    const { pending, failing } = mapRepoPrChecks(checks, []);
    return {
      ownPr: mapPrSnapshot(fakePr({ commits: rollup(...checks) }), repo).checks,
      othersPr: failing.length > 0 ? "failing" : pending.length > 0 ? "pending" : "passing",
    };
  };

  it.each<[why: string, checks: Check[], verdict: "passing" | "pending" | "failing"]>([
    ["a cancelled run replaced by a green one", [run(1, "CANCELLED"), run(2, "SUCCESS")], "passing"],
    ["the same, listed the other way round", [run(2, "SUCCESS"), run(1, "CANCELLED")], "passing"],
    ["a green run replaced by a failed one", [run(1, "SUCCESS"), run(2, "FAILURE")], "failing"],
    ["a green run replaced by one still going", [run(1, "SUCCESS"), run(2, "")], "pending"],
    ["a run that went stale", [run(1, "STALE")], "failing"],
    ["a stale run replaced by a green one", [run(1, "STALE"), run(2, "SUCCESS")], "passing"],
    [
      "a newer green job of that name in another workflow",
      [run(3, "FAILURE", { workflow: 2 }), run(5, "SUCCESS")],
      "failing",
    ],
    [
      "a newer green run of that name by another app",
      [run(1, "FAILURE", { app: 10 }), run(2, "SUCCESS", { app: 20 })],
      "failing",
    ],
    ["a newer green run by the same app", [run(1, "FAILURE", { app: 10 }), run(2, "SUCCESS", { app: 10 })], "passing"],
    [
      "a newer green run of another name",
      [run(1, "FAILURE", { name: "a" }), run(2, "SUCCESS", { name: "b" })],
      "failing",
    ],
    ["a failed run without a name", [run(1, "SUCCESS"), unnamed], "failing"],
    ["a failed status beside a green run", [run(1, "SUCCESS"), status("ERROR")], "failing"],
    ["a pending status beside a green run", [run(1, "SUCCESS"), status("PENDING")], "pending"],
    ["checks that were skipped or are neutral", [run(1, "SKIPPED"), run(2, "NEUTRAL", { name: "b" })], "passing"],
  ])("with %s", (_why, checks, verdict) => {
    const both = { ownPr: verdict, othersPr: verdict };
    expect(verdicts(checks.map(required)), "required").toEqual(both);
    // Without branch protection nothing is required, GitHub would refuse no merge, and every check counts.
    expect(verdicts(checks.map(optional)), "none required").toEqual(both);
  });

  it("takes the newest run's word on whether the check is required", () => {
    for (const checks of [
      [required(run(2, "SUCCESS")), optional(run(1, "FAILURE"))],
      [required(run(1, "CANCELLED")), optional(run(2, "SUCCESS"))],
    ]) {
      const snapshot = mapPrSnapshot(fakePr({ commits: rollup(...checks) }), repo);
      expect(snapshot.checks).toBe("passing");
      expect(snapshot).not.toHaveProperty("optionalChecks");
    }
  });
});
