import {
  countReviewIssues,
  prReviewDedupeKey,
  SAIL_MERGE_EPIC_PRS,
  SAIL_REVIEW_PRS,
  type PrReviewRunOutput,
  type PrSnapshot,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { NO_GIT_HOSTS, type GitHostActions } from "../../integrations/git/gitHosts.ts";
import { mergeTaskPr } from "../../integrations/git/mergeTaskPr.ts";
import { createTestHarness } from "../../test/harness.ts";
import { ownersTask } from "../../test/tasks.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { NO_BASE_MERGE_CHECK, NO_RUNNER } from "../types.ts";
import { mergeEpicPrs } from "./mergeEpicPrs.ts";
import { reviewHandoff, reviewPrs } from "./reviewPrs.ts";

// What the user's sign-off lets through (docs/features/sail.md#sign-off): reviewers' "Needs a person" requests, never
// their ordinary findings.

const plan = { phases: [{ title: "Do", steps: [{ title: "it", status: "done" as const }] }] };
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";
const SHA_C = "c3d4e5f60718293a4b5c6d7e8f9012345678a1b2";
const COPY = "Needs a person: sign off the new wording";
const PRICE = "Needs a person: decide the price";

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

function setup() {
  const merged: string[] = [];
  const h = createTestHarness({ integrations: { automations: [reviewPrs, mergeEpicPrs] } });
  const s = h.services;
  const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
    state: "open",
    title: "feat: the thing",
    checks: "passing",
    reviewDecision: null,
    mergeable: "mergeable",
    mergeState: "clean",
    headRef: "feat/thing",
    baseRef: "main",
    defaultBranch: "main",
    updatedAt: null,
    headOid: SHA_A,
    canMerge: true,
    mergeMethods: ["squash"],
    ...over,
  });
  const deps = {
    services: s,
    merges: {
      mergeIntoTarget: async (link, { stillAllowed, ...input }) => {
        stillAllowed?.(true);
        merged.push(input.headOid);
        s.links.setSnapshot(link.id, snapshot({ state: "merged", headOid: input.headOid }));
      },
    },
    hosts: { resolve: async () => null, forHost: () => null },
  } satisfies Parameters<typeof mergeTaskPr>[0];
  const gitHosts: GitHostActions = {
    ...NO_GIT_HOSTS,
    mergeAutoMergeTask: (taskId, input, actor) => mergeTaskPr(deps, taskId, input, actor),
  };
  const engine = createSailEngine({
    services: () => s,
    bus: h.bus,
    runner: NO_RUNNER,
    gitHosts,
    baseMergeCheck: NO_BASE_MERGE_CHECK,
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const task = ownersTask(s, {
    projectId: project.id,
    title: "Add the thing",
    plan,
    links: [{ value: "https://github.com/acme/app/pull/7" }],
  });
  s.tasks.update(task.id, { autoReview: false }, "user");
  s.tasks.move(task.id, { status: "review" }, "agent");
  s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode: "on", config: { intoMain: true } });
  s.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "on" });
  const linkId = s.tasks.summary(task.id).links.find((l) => l.kind === "pr")!.id;
  const setPr = (over: Partial<PrSnapshot> = {}) => s.links.setSnapshot(linkId, snapshot(over));
  let round = 0;
  /** A finished review of the head, with these points; its run asks for the user as the real one does. */
  const reviewed = (
    headOid: string,
    points: { requests?: string[]; major?: number; old?: boolean; belowThreshold?: boolean },
    on = linkId,
  ) => {
    round += 1;
    const requests = points.requests ?? [];
    const issue = (severity: "blocking" | "major", title: string) => ({ severity, title, body: "", fyi: false });
    const issues = [
      ...requests.map((title) => issue("blocking", title)),
      ...Array.from({ length: points.major ?? 0 }, (_, i) => issue("major", `Bug ${i}`)),
    ];
    const handoff = reviewHandoff(issues.length, round, 3, requests.length);
    const output: PrReviewRunOutput = {
      kind: "pr_review",
      linkId: on,
      prUrl: "https://github.com/acme/app/pull/7",
      headOid,
      baseRef: "main",
      round,
      maxRounds: 3,
      reviewUrl: `https://github.com/acme/app/pull/7#pullrequestreview-${round}`,
      reviewId: round,
      ...countReviewIssues(issues),
      threshold: "major",
      actionable: issues.length,
      handoff,
      // An old review leaves `requests` out, and here has a minor point too, or rated its requests minor.
      ...(points.old
        ? { counts: { blocking: requests.length, major: 0, minor: 1, nit: 0 } }
        : points.belowThreshold
          ? { counts: { blocking: 0, major: 0, minor: requests.length, nit: 0 }, actionable: 0, handoff: "clean" }
          : { requests: requests.length }),
      ...(requests.length > 0 ? { needsPerson: requests } : {}),
    };
    const run = s.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: prReviewDedupeKey(on, headOid), summary: "review", taskId: task.id },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    s.sail.finish(run.id, { output: { ...output }, ...(requests.length > 0 ? { needsAttention: true } : {}) });
  };
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  /** The user, on the board, sets Check with me to Never. */
  const never = () => s.tasks.update(task.id, { autoMerge: true }, "user", { byUser: true });
  const waiting = () => (s.tasks.detail(task.id).awaitsSignOff ?? []).map((ask) => ask.request);
  /** The user presses Sign off, having been shown `requests` on one pull request. */
  const signOff = (requests: string[], on = linkId) =>
    s.tasks.signOff(
      task.id,
      requests.map((request) => ({ linkId: on, request })),
      "user",
    );
  const why = () => s.tasks.detail(task.id).notMerging?.reason ?? null;
  return { ...h, s, task, linkId, snapshot, setPr, reviewed, pass, never, waiting, signOff, why, merged, deps };
}

describe("the user's sign-off", () => {
  it("merges once the user turns on Sail merge after a reviewer asked for a person", async () => {
    const { setPr, reviewed, pass, never, merged } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    await pass();
    expect(merged).toEqual([]);
    never();
    await pass();
    expect(merged).toEqual([SHA_A]);
  });

  it("lets the agent fix a major finding and merges, without the user", async () => {
    const { setPr, reviewed, pass, never, merged, why } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    never();
    setPr({ headOid: SHA_B });
    reviewed(SHA_B, { major: 1 });
    await pass();
    expect(merged).toEqual([]);
    expect(why()).toBe("Review PRs found 1 point(s) at or above major");
    setPr({ headOid: SHA_C });
    reviewed(SHA_C, {});
    await pass();
    expect(merged).toEqual([SHA_C]);
  });

  it("signs off the request alone when the same review has a finding too", async () => {
    const { s, task, setPr, reviewed, pass, never, merged, why } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY], major: 1 });
    // Set by an agent, so the request still waits and both are said.
    s.tasks.update(task.id, { autoMerge: true }, "agent");
    expect(why()).toBe(
      "Review PRs found 1 point(s) at or above major, and a reviewer asks for the user's sign-off: sign off the new wording",
    );
    never();
    await pass();
    expect(merged).toEqual([]);
    expect(why()).toBe("Review PRs found 1 point(s) at or above major");
  });

  it("covers a last change: its review, the same request repeated, and then the merge", async () => {
    const { setPr, reviewed, pass, never, merged, why, waiting } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    never();
    setPr({ headOid: SHA_B });
    await pass();
    expect(merged).toEqual([]);
    expect(why()).toContain("hasn't reviewed PR #7 at its head yet");
    reviewed(SHA_B, { requests: ["Needs a person:  Sign off the new wording."] });
    expect(waiting()).toEqual([]);
    await pass();
    expect(merged).toEqual([SHA_B]);
  });

  it("stops again on a new request, until the user signs that off", async () => {
    const { task, setPr, reviewed, pass, never, merged, why, deps, waiting, signOff } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    never();
    setPr({ headOid: SHA_B });
    reviewed(SHA_B, { requests: [COPY, PRICE] });
    await pass();
    expect(merged).toEqual([]);
    expect(why()).toBe("a reviewer asks for the user's sign-off: decide the price");
    expect(waiting()).toEqual([PRICE]);
    // merge_task_pr goes through the same gate.
    await expect(mergeTaskPr(deps, task.id, {}, "agent")).rejects.toThrow(
      "asks for the user's sign-off: decide the price",
    );
    signOff([PRICE]);
    expect(waiting()).toEqual([]);
    await pass();
    expect(merged).toEqual([SHA_B]);
  });

  it("still waits for the checks and for conflicts", async () => {
    const { setPr, reviewed, pass, never, merged, why } = setup();
    setPr({ checks: "failing" });
    reviewed(SHA_A, { requests: [COPY] });
    never();
    await pass();
    expect(why()).toBe("its checks are failing");
    setPr({ mergeable: "conflicting" });
    await pass();
    expect(why()).toBe("PR #7 conflicts with main");
    expect(merged).toEqual([]);
    setPr();
    await pass();
    expect(merged).toEqual([SHA_A]);
  });

  it("isn't an agent's to give, and is the user's on a task that is on Never already", async () => {
    const { s, task, setPr, reviewed, pass, never, merged } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    s.tasks.update(task.id, { autoMerge: true }, "agent");
    await pass();
    expect(merged).toEqual([]);
    expect(s.tasks.summary(task.id).signOffs).toBeUndefined();
    never();
    expect(s.tasks.summary(task.id).signOffs).toMatchObject([{ request: COPY, by: "user" }]);
    await pass();
    expect(merged).toEqual([SHA_A]);
  });

  it("covers only what a review asks, once, and says so in the Logbook", () => {
    const { s, task, setPr, reviewed, signOff } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    expect(() => signOff([COPY, PRICE])).toThrow("nothing was signed off");
    expect(s.tasks.summary(task.id).signOffs).toBeUndefined();
    signOff([COPY]);
    signOff([COPY]);
    expect(s.tasks.summary(task.id).signOffs).toHaveLength(1);
    const logged = s.tasks.detail(task.id).events.filter((e) => e.type === "signed_off");
    expect(logged.map((e) => e.payload)).toEqual([{ requests: [COPY] }]);
  });

  it("takes the flag that asked the user off, but not while another request stands", () => {
    const { s, task, setPr, reviewed, signOff } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY, PRICE] });
    const flagged = () => s.tasks.summary(task.id).attention.some((r) => r.kind === "sail");
    expect(flagged()).toBe(true);
    signOff([COPY]);
    expect(flagged()).toBe(true);
    signOff([PRICE]);
    expect(flagged()).toBe(false);
  });

  it("takes the flag off when an earlier review asked something the newest no longer does", () => {
    const { s, task, setPr, reviewed, waiting, signOff } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    setPr({ headOid: SHA_B });
    reviewed(SHA_B, { requests: [PRICE] });
    expect(waiting()).toEqual([PRICE]);
    signOff([PRICE]);
    expect(s.tasks.summary(task.id).attention.some((r) => r.kind === "sail")).toBe(false);
  });

  it("is taken back when the user wants to look at the pull request again, not when an agent says so", async () => {
    const { s, task, setPr, reviewed, pass, never, merged, why, waiting } = setup();
    setPr({ checks: "failing" });
    reviewed(SHA_A, { requests: [COPY] });
    never();
    s.tasks.update(task.id, { autoMerge: false }, "agent");
    expect(s.tasks.summary(task.id).signOffs).toHaveLength(1);
    never();
    s.tasks.update(task.id, { autoMerge: null }, "user", { byUser: true });
    expect(s.tasks.summary(task.id).signOffs).toBeUndefined();
    expect(waiting()).toEqual([COPY]);
    expect(s.tasks.detail(task.id).events.filter((e) => e.type === "sign_off_withdrawn")).toHaveLength(1);
    setPr();
    s.tasks.update(task.id, { autoMerge: true }, "agent");
    await pass();
    expect(merged).toEqual([]);
    expect(why()).toBe("a reviewer asks for the user's sign-off: sign off the new wording");
  });

  it("says a review from before requests were counted needs another, when it had another point", () => {
    const { setPr, reviewed, never, why } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY], old: true });
    never();
    expect(why()).toContain("is from before a sign-off could settle it");
  });

  it("holds for a request an older review rated below the threshold, until it is signed off", async () => {
    const { s, task, setPr, reviewed, pass, merged, waiting, signOff, why, deps } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY], belowThreshold: true });
    s.tasks.update(task.id, { autoMerge: true }, "agent");
    await pass();
    expect(merged).toEqual([]);
    expect(waiting()).toEqual([COPY]);
    expect(why()).toBe("a reviewer asks for the user's sign-off: sign off the new wording");
    await expect(mergeTaskPr(deps, task.id, {}, "agent")).rejects.toThrow("asks for the user's sign-off");
    signOff([COPY]);
    await pass();
    expect(merged).toEqual([SHA_A]);
  });

  it("asks for what the review of the head asks when the branch goes back to an earlier commit", async () => {
    const { s, task, setPr, reviewed, pass, merged, waiting, signOff, why } = setup();
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    setPr({ headOid: SHA_B });
    reviewed(SHA_B, { requests: [PRICE] });
    s.tasks.update(task.id, { autoMerge: true }, "agent");
    expect(waiting()).toEqual([PRICE]);
    setPr({ headOid: SHA_A });
    expect(waiting()).toEqual([COPY]);
    expect(why()).toBe("a reviewer asks for the user's sign-off: sign off the new wording");
    // Read against another branch, that review says nothing of this head: the newest one asks still.
    setPr({ headOid: SHA_A, baseRef: "develop" });
    expect(waiting()).toEqual([PRICE]);
    setPr({ headOid: SHA_A });
    signOff([COPY]);
    expect(waiting()).toEqual([]);
    await pass();
    expect(merged).toEqual([SHA_A]);
  });

  it("covers the pull request it was given on, never another's request with the same title", () => {
    const { s, task, linkId, snapshot, setPr, reviewed, never, waiting, signOff } = setup();
    const other = s.links.add(task.id, { value: "https://github.com/acme/app/pull/8" }, "agent").id;
    s.links.setSnapshot(other, snapshot());
    setPr();
    reviewed(SHA_A, { requests: [COPY] });
    // The panel is open with the first one's request as the second one's review comes in.
    reviewed(SHA_A, { requests: [COPY, PRICE] }, other);
    signOff([COPY]);
    expect(s.tasks.summary(task.id).signOffs).toMatchObject([{ linkId, request: COPY }]);
    expect(s.tasks.detail(task.id).awaitsSignOff).toEqual([
      { linkId: other, request: COPY },
      { linkId: other, request: PRICE },
    ]);
    // Asked on the other one only.
    expect(() => signOff([PRICE])).toThrow("nothing was signed off");
    signOff([COPY], other);
    expect(waiting()).toEqual([PRICE]);
    // Never is for everything asked so far, on each of them.
    never();
    expect(waiting()).toEqual([]);
  });
});
