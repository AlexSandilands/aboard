import {
  combinedKey,
  prReviewDedupeKey,
  reviewHandoffKey,
  type PrReviewRunOutput,
  type SailRun,
  type TaskDetail,
  type TaskReview,
  type TaskReviewSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  carriedText,
  flaggedReview,
  handOffFailed,
  isCurrent,
  prName,
  reviewerState,
  reviewerNote,
  reviewRounds,
  reviewsSummary,
  roundDetail,
  roundName,
  roundNeedsYou,
  roundState,
  roundTitle,
  splitRuns,
  verdictText,
  type PrRound,
} from "./rounds.logic";

const A = "a90b3f1".padEnd(40, "0");
const B = "7c2de08".padEnd(40, "0");
const C = "e41c7d2".padEnd(40, "0");
const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 10, minute)).toISOString();

let minute = 0;
function run(patch: Partial<SailRun> = {}): SailRun {
  minute += 1;
  return {
    id: `run${minute}`,
    automation: "review_prs",
    taskId: "t",
    projectId: "p",
    status: "succeeded",
    dryRun: false,
    output: null,
    model: null,
    error: null,
    summary: "review PR #214",
    dedupeKey: "",
    deferred: null,
    needsAttention: false,
    dismissedAt: null,
    createdAt: at(minute),
    startedAt: at(minute),
    finishedAt: at(minute),
    ...patch,
  } as SailRun;
}

interface Verdict {
  head: string;
  round: number;
  slot?: string;
  link?: string;
  major?: number;
  minor?: number;
  asks?: string[];
  /** Anything else its verdict says. */
  with?: Partial<PrReviewRunOutput>;
}

function reviewed({
  head,
  round,
  slot = "default",
  link = "l1",
  major = 0,
  minor = 0,
  asks = [],
  with: more,
}: Verdict): SailRun {
  const output: PrReviewRunOutput = {
    kind: "pr_review",
    linkId: link,
    prUrl: "https://github.com/acme/web/pull/214",
    headOid: head,
    baseRef: "main",
    round,
    maxRounds: 3,
    reviewUrl: "https://github.com/acme/web/pull/214#r",
    reviewId: round,
    counts: { blocking: asks.length, major, minor, nit: 0 },
    fyi: 0,
    threshold: "major",
    actionable: major + asks.length,
    handoff: major ? "fix" : asks.length ? "needs_person" : "clean",
    needsPerson: asks,
    requests: asks.length,
    reviewer: { slotId: slot, provider: "codex", model: "gpt-5.5" },
    ...more,
  };
  return run({ dedupeKey: prReviewDedupeKey(link, head, slot), output: { ...output } });
}

/** The finished hand-off of these reviews of commit A. */
const handedOn = (...reviews: SailRun[]) =>
  run({
    dedupeKey: reviewHandoffKey("l1", A, combinedKey(reviews.map((r) => r.output as PrReviewRunOutput))),
    output: { kind: "review_handoff" },
  });

const attempted = (head: string, patch: Partial<SailRun>, slot?: string) =>
  run({ dedupeKey: prReviewDedupeKey("l1", head, slot), ...patch });

const local = (round: number, minutes: number, patch: Partial<TaskReview> = {}): TaskReview =>
  ({
    id: `local${round}`,
    round,
    cycle: 1,
    status: "submitted",
    reviewer: "Claude Code",
    skill: null,
    findings: [],
    createdAt: at(minutes),
    completedAt: at(minutes),
    ...patch,
  }) as unknown as TaskReview;
const findings = (...statuses: Array<"open" | "fixed">) =>
  statuses.map((status) => ({ status, severity: "major" })) as TaskReview["findings"];

const task = (patch: Partial<TaskDetail> = {}) =>
  ({ reviews: [], review: null, attention: [], links: [], status: "review", notMerging: null, ...patch }) as TaskDetail;
const prLink = (id: string, number: number) =>
  ({ id, kind: "pr", url: "", ref: { host: "github.com", repo: "acme/web", number } }) as TaskDetail["links"][number];
const badge = (patch: Partial<TaskReviewSummary> = {}): TaskReviewSummary => ({
  state: "clean",
  round: 1,
  maxRounds: 3,
  open: { blocking: 0, major: 0, minor: 0, nit: 0 },
  byBoard: false,
  verifiedOnPr: false,
  ...patch,
});
const flag = (kind: string, severity = "warning") => ({ kind, severity }) as TaskDetail["attention"][number];

/** Rounds of runs given oldest first, as they were made. */
const prRounds = (runs: SailRun[], patch: Partial<TaskDetail> = {}) =>
  reviewRounds(task(patch), [...runs].reverse()) as PrRound[];

describe("splitRuns", () => {
  const runs = [
    reviewed({ head: A, round: 1 }),
    attempted(B, { status: "failed" }),
    attempted(B, { status: "running" }, "second"),
    attempted(B, { status: "skipped", output: { roundsUsedUp: true } }),
    run({ dedupeKey: reviewHandoffKey("l1", A, "review@1") }),
    run({ dedupeKey: `retried:run9:${prReviewDedupeKey("l1", A)}`, status: "failed" }),
    // From before keys named the link.
    { ...reviewed({ head: A, round: 1 }), dedupeKey: "review:t:1" },
    run({ dedupeKey: "review:t:2" }),
    attempted(C, { status: "skipped", dryRun: true }),
    run({ dedupeKey: "review:repo-poll-failed:p", status: "failed" }),
    run({ automation: "fix_prs", dedupeKey: "fix:l1" }),
  ];

  it("puts every run in exactly one list, in the order given", () => {
    const { reviews, others } = splitRuns(runs, true);
    expect(reviews).toEqual(runs.slice(0, 7));
    expect(others).toEqual(runs.slice(7));
  });

  it("shows each review run in one place of one round", () => {
    const { reviews } = splitRuns(runs, true);
    const shown = prRounds(runs).flatMap((r) => [
      ...r.reviewers.flatMap((reviewer) => [reviewer.run, ...reviewer.others]),
      ...r.handoffs,
    ]);
    expect(shown.map((r) => r.id).sort()).toEqual(reviews.map((r) => r.id).sort());
  });
});

describe("splitRuns with Reviews hidden", () => {
  it("leaves the reviews with the other runs, so they are still listed", () => {
    const runs = [reviewed({ head: A, round: 1 }), run({ automation: "fix_prs", dedupeKey: "fix:l1" })];
    expect(splitRuns(runs, false)).toEqual({ reviews: [], others: runs });
  });
});

describe("reviewRounds", () => {
  it("lists both kinds newest first, with one round for the reviewers of a commit", () => {
    minute = 20;
    const runs = [
      reviewed({ head: A, round: 1 }),
      reviewed({ head: A, round: 1, slot: "second" }),
      reviewed({ head: B, round: 2 }),
    ];
    const rounds = reviewRounds(task({ reviews: [local(1, 1), local(2, 5)] }), [...runs].reverse());
    expect(rounds.map((r) => roundName(r, null))).toEqual([
      "Pull request, round 2",
      "Pull request, round 1",
      "Local, round 2",
      "Local, round 1",
    ]);
    expect(rounds.map((r) => r.newest)).toEqual([true, false, true, false]);
    expect((rounds[1] as PrRound).reviewers.map((r) => r.slotId)).toEqual(["default", "second"]);
  });

  it("puts a local round run after the pull request's on top", () => {
    minute = 1;
    const rounds = reviewRounds(task({ reviews: [local(1, 30)] }), [reviewed({ head: A, round: 1 })]);
    expect(rounds.map((r) => r.kind)).toEqual(["local", "pr"]);
  });

  it("counts on from the last round while a review has no verdict", () => {
    const [top] = prRounds([reviewed({ head: A, round: 1 }), attempted(B, { status: "running" })]);
    expect(top).toMatchObject({ round: 2, maxRounds: 3 });
    expect(roundTitle(top!, null, null)).toBe("Pull request, round 2 of 3 · commit 7c2de08");
    const [first] = prRounds([attempted(A, { status: "running" })]);
    expect(roundTitle(first!, null, null)).toBe("Pull request, round 1 · commit a90b3f1");
  });

  it("gives a notice that the rounds are used up no round of its own", () => {
    const [top] = prRounds([
      reviewed({ head: A, round: 3 }),
      attempted(B, { status: "skipped", output: { roundsUsedUp: true } }),
    ]);
    expect(roundName(top!, null)).toBe("Pull request");
    expect(roundState(top!, task())).toMatchObject({ word: "No rounds left", tone: "warning" });
  });

  it("says a verdict was kept, not reviewed again", () => {
    const first = reviewed({ head: A, round: 1 });
    const kept = reviewed({ head: B, round: 1 });
    kept.output = { ...kept.output, basis: "carried", carriedFrom: A };
    const [top] = prRounds([first, kept]) as [PrRound];
    expect(roundTitle(top, null, null)).toBe("Pull request, round 1, kept · commit 7c2de08");
    expect(carriedText(top.carried!)).toBe("Kept from a90b3f1 after merging main in, so it used no round");
  });

  it("shows a reviewer's newest try with the others under it, and keeps a verdict a later try didn't replace", () => {
    const failed = attempted(A, { status: "failed", dedupeKey: `retried:x:${prReviewDedupeKey("l1", A)}` });
    const good = reviewed({ head: A, round: 1 });
    const [tried] = prRounds([failed, good]) as [PrRound];
    expect(tried.reviewers).toHaveLength(1);
    expect(tried.reviewers[0]).toMatchObject({ run: { id: good.id }, others: [{ id: failed.id }] });
    const [kept] = prRounds([good, attempted(A, { status: "skipped" })]) as [PrRound];
    expect(kept.reviewers[0]!.run.id).toBe(good.id);
  });

  it("keeps the rounds of each pull request apart, and names them only then", () => {
    const links = [prLink("l1", 214), prLink("l2", 9)];
    const rounds = prRounds([reviewed({ head: A, round: 1 }), reviewed({ head: B, round: 1, link: "l2" })], { links });
    expect(rounds.every((r) => r.newest)).toBe(true);
    expect(rounds.map((r) => prName(r, rounds, links))).toEqual(["#9", "#214"]);
    expect(prName(rounds[1]!, [rounds[1]!], [links[0]!])).toBeNull();
    // Its link was removed from the task.
    expect(prName(rounds[1]!, rounds, [links[1]!])).toBe("#214");
  });
});

describe("roundState", () => {
  const word = (runs: SailRun[], patch: Partial<TaskDetail> = {}) => roundState(prRounds(runs, patch)[0]!, task(patch));

  it("says what a pull request's round found", () => {
    expect(word([reviewed({ head: A, round: 1, minor: 2 })])).toMatchObject({ word: "Clean", tone: "success" });
    const two = [reviewed({ head: A, round: 1, major: 2 }), reviewed({ head: A, round: 1, slot: "second", major: 1 })];
    expect(word(two)).toMatchObject({ word: "3 major", tone: "warning" });
  });

  it("mutes what a later commit or finishing the task made history", () => {
    const rounds = prRounds([reviewed({ head: A, round: 1, major: 2 }), reviewed({ head: B, round: 2 })]);
    expect(roundState(rounds[1]!, task())).toMatchObject({ word: "2 major", tone: "muted" });
    expect(isCurrent(rounds[0]!, task({ status: "done" }))).toBe(false);
  });

  it("says a review is going before what the others found, then that one failed", () => {
    const found = reviewed({ head: A, round: 1, major: 1 });
    expect(word([found, attempted(A, { status: "running" }, "second")]).word).toBe("Reviewing");
    expect(word([found, attempted(A, { status: "failed" }, "second")])).toMatchObject({
      word: "1 reviewer failed",
      tone: "error",
    });
    expect(word([attempted(A, { status: "failed" })]).word).toBe("Review failed");
  });

  it("doesn't count a reviewer as failed once its run was retried", () => {
    const retried = attempted(A, { status: "failed", dedupeKey: `retried:x:${prReviewDedupeKey("l1", A)}` });
    expect(word([retried])).toMatchObject({ word: "Retried", tone: "muted" });
  });

  it("doesn't call a round clean while a reviewer never looked", () => {
    expect(word([reviewed({ head: A, round: 1 }), attempted(A, { status: "skipped" }, "second")]).word).toBe("Skipped");
  });

  it("waits for the user until they sign off", () => {
    const request = "Needs a person: decide how long a basket is kept";
    const asked = reviewed({ head: A, round: 1, minor: 1, asks: [request] });
    const waiting = { links: [prLink("l1", 214)], awaitsSignOff: [{ linkId: "l1", request }] };
    expect(word([asked], waiting)).toMatchObject({ word: "Waiting for you", tone: "warning" });
    expect(verdictText(prRounds([asked], waiting)[0]!.reviewers[0]!)).toBe("1 point for you, 1 minor");
    // With Review PRs switched off, nothing asks for the sign-off.
    expect(word([asked]).word).toBe("Points for you");
    const signed = { signOffs: [{ linkId: "l1", request, by: "me", at: at(0) }] };
    expect(word([asked], signed)).toMatchObject({ word: "Clean", tone: "success" });
    const [reviewer] = prRounds([asked], signed)[0]!.reviewers;
    expect(verdictText(reviewer!)).toBe("1 minor · 1 signed off");
    expect(reviewerState(reviewer!, true).mark).toBe("clean");
  });

  it("says how a local round went", () => {
    const of = (review: Partial<TaskReview>, patch: Partial<TaskDetail> = {}) => {
      const t = task({ reviews: [local(1, 1, review)], ...patch });
      return roundState(reviewRounds(t, [])[0]!, t);
    };
    expect(of({})).toMatchObject({ word: "Clean", tone: "success" });
    expect(of({ findings: findings("fixed") }).word).toBe("Settled");
    expect(of({ findings: findings("fixed", "open") })).toMatchObject({ word: "1 open", tone: "warning" });
    expect(of({ status: "pending" }).word).toBe("Waiting for a reviewer");
    expect(of({ status: "pending" }, { attention: [flag("review_unattended")] }).tone).toBe("warning");
    expect(of({ findings: findings("fixed") }, { review: badge({ state: "fixed" }) }).word).toBe("Fixed, re-review");
  });
});

describe("what a round says", () => {
  it("names a local round's limit, in its cycle when it is a later one", () => {
    const [round] = reviewRounds(task({ reviews: [local(4, 1, { skill: "house" })] }), []);
    expect(roundTitle(round!, null, badge({ round: 1 }))).toBe(
      "Local, round 4, 1 of 3 this cycle · Claude Code · house",
    );
    expect(roundTitle(round!, null, badge({ round: 4, maxRounds: 5 }))).toBe(
      "Local, round 4 of 5 · Claude Code · house",
    );
  });

  it("sums an earlier round up in a line", () => {
    const runs = [reviewed({ head: A, round: 1, major: 1 }), reviewed({ head: A, round: 1, slot: "second", minor: 2 })];
    expect(roundDetail(prRounds(runs)[0]!)).toBe("2 reviewers · 1 major, 2 minor · commit a90b3f1");
    const going = [runs[0]!, attempted(A, { status: "running" }, "second")];
    expect(roundDetail(prRounds(going)[0]!)).toBe("2 reviewers · 1 still reviewing · commit a90b3f1");
    const [round] = reviewRounds(task({ reviews: [local(1, 1, { findings: findings("fixed") })] }), []);
    expect(roundDetail(round!)).toBe("Claude Code · 1 finding");
  });
});

describe("what still shows while earlier rounds are folded", () => {
  it("is a round that is going, and the one behind the task's flag", () => {
    const failed = attempted(A, { status: "failed", needsAttention: true });
    const runs = [failed, reviewed({ head: B, round: 2 })];
    const flagged = flaggedReview([...runs].reverse(), [flag("sail")]);
    expect(flagged?.id).toBe(failed.id);
    const [newer, older] = prRounds(runs);
    expect(roundNeedsYou(older!, [], flagged)).toBe(true);
    expect(roundNeedsYou(older!, [], null)).toBe(false);
    expect(roundNeedsYou(newer!, [], flagged)).toBe(false);
  });

  it("isn't about reviews when another run raised the flag", () => {
    const fix = run({ automation: "fix_prs", dedupeKey: "fix:l1", needsAttention: true });
    expect(flaggedReview([fix], [flag("sail")])).toBeNull();
    expect(flaggedReview([attempted(A, { status: "failed", needsAttention: true })], [])).toBeNull();
  });
});

describe("reviewsSummary", () => {
  const failed = attempted(A, { status: "failed", needsAttention: true });
  const runs = [reviewed({ head: B, round: 2 }), failed];
  const reviews = [local(1, 0, { findings: findings("open") }), local(2, 1)];
  const of = (patch: Partial<TaskDetail>, reason: TaskDetail["attention"][number] | null = null) => {
    const t = task({ reviews, ...patch });
    return reviewsSummary(reviewRounds(t, runs), t, reason, reason?.kind === "sail" ? failed : null);
  };

  it("is about the newest round, unless a flag is about another", () => {
    expect(of({})).toMatchObject({ kind: "pr", state: { word: "Clean" } });
    expect(of({}, flag("review_stuck"))?.kind).toBe("local");
    expect(of({}, flag("sail"))).toMatchObject({ kind: "pr", state: { word: "Review failed" } });
    expect(reviewsSummary([], task(), null, null)).toBeNull();
  });

  it("isn't clean while an earlier local round has a finding to fix", () => {
    const review = badge({ state: "changes_requested", round: 2, open: { blocking: 0, major: 1, minor: 0, nit: 0 } });
    const open = { kind: "local", state: { word: "1 open", tone: "warning" } };
    expect(of({ review })).toMatchObject(open);
    const t = task({ reviews, review });
    const rounds = reviewRounds(t, []);
    expect(reviewsSummary(rounds, t, null, null)).toMatchObject(open);
    // With the board reviewer's flag up, which is about the same findings.
    expect(of({ review: { ...review, byBoard: true } }, flag("review_unattended"))).toMatchObject(open);
    // The round itself did come back clean.
    expect(roundState(rounds[0]!, t).word).toBe("Clean");
  });
});

describe("several reviewers", () => {
  const two = { reviewers: 2 };

  it("isn't clean while one of them hasn't started, which leaves no run", () => {
    const first = reviewed({ head: A, round: 1, with: two });
    const [round] = prRounds([first]);
    expect(roundState(round!, task())).toMatchObject({ word: "1 of 2 reviewed", tone: "info", mark: "waiting" });
    expect(roundDetail(round!)).toBe("1 of 2 reviewers · no issues · commit a90b3f1");
    // Handed on without the other, which was no longer waited for.
    const handoff = handedOn(first);
    expect(roundState(prRounds([first, handoff])[0]!, task()).word).toBe("Clean");
    const both = [first, reviewed({ head: A, round: 1, slot: "second", with: two })];
    expect(roundState(prRounds(both)[0]!, task()).word).toBe("Clean");
  });

  it("gives each its own round and limit where they differ", () => {
    const once = reviewed({ head: A, round: 1, with: { maxRounds: 1 } });
    const five = reviewed({ head: A, round: 1, slot: "second", with: { maxRounds: 5 } });
    const [round] = prRounds([once, five]);
    expect(roundTitle(round!, null, null)).toBe("Pull request, round 1 · commit a90b3f1");
    expect(round!.reviewers.map((r) => reviewerNote(r, round!))).toEqual(["round 1 of 1", "round 1 of 5"]);
    const same = prRounds([reviewed({ head: A, round: 1 }), reviewed({ head: A, round: 1, slot: "second" })])[0]!;
    expect(roundTitle(same, null, null)).toBe("Pull request, round 1 of 3 · commit a90b3f1");
    expect(same.reviewers.map((r) => reviewerNote(r, same))).toEqual([null, null]);
  });

  it("counts one that joined later from its own first round", () => {
    const runs = [
      reviewed({ head: A, round: 1 }),
      reviewed({ head: B, round: 2 }),
      attempted(B, { status: "running" }, "second"),
    ];
    const [round] = prRounds(runs);
    expect(roundTitle(round!, null, null)).toBe("Pull request · commit 7c2de08");
    expect(round!.reviewers.map((r) => reviewerNote(r, round!))).toEqual(["round 2 of 3", "round 1"]);
  });

  it("says which verdict was kept when another reviewer looked again", () => {
    const kept = reviewed({ head: B, round: 1, with: { basis: "carried", carriedFrom: A } });
    for (const other of [
      reviewed({ head: B, round: 1, slot: "second" }),
      attempted(B, { status: "running" }, "second"),
      attempted(B, { status: "failed" }, "second"),
    ]) {
      const [round] = prRounds([kept, other]);
      expect(round!.carried).toBeNull();
      expect(round!.reviewers.map((r) => reviewerNote(r, round!)?.includes("kept from a90b3f1") ?? false)).toEqual([
        true,
        false,
      ]);
    }
    const all = prRounds([kept, reviewed({ head: B, round: 1, slot: "second", with: kept.output! })])[0]!;
    expect(all.carried?.from).toBe(A);
    expect(reviewerNote(all.reviewers[0]!, all)).toBeNull();
  });
});

describe("a pull request that goes into another branch since", () => {
  const into = (baseRef: string) => ({
    links: [{ ...prLink("l1", 214), snapshot: { baseRef } } as TaskDetail["links"][number]],
  });

  it("loses the verdict on the old one when the next try is skipped", () => {
    const good = reviewed({ head: A, round: 1 });
    const skipped = attempted(A, { status: "skipped" });
    const [moved] = prRounds([good, skipped], into("develop"));
    expect(moved!.reviewers[0]).toMatchObject({ run: { id: skipped.id }, output: null, others: [{ id: good.id }] });
    expect(roundState(moved!, task()).word).toBe("Skipped");
    expect(prRounds([good, skipped], into("main"))[0]!.reviewers[0]!.run.id).toBe(good.id);
    // The next review of the commit is a round more.
    const again = prRounds([good, attempted(A, { status: "running" })], into("develop"))[0]!;
    expect(again).toMatchObject({ round: 2, maxRounds: 3 });
  });

  it("isn't clean until every reviewer has read it against the new one", () => {
    const of = (slot: string, reviewId: number, more: Partial<PrReviewRunOutput> = {}, major = 0) =>
      reviewed({ head: A, round: 1, slot, major, with: { reviewers: 2, reviewId, ...more } });
    const old = [of("default", 1), of("second", 2, {}, 1)];
    const before = [...old, handedOn(...old)];
    const [none] = prRounds(before, into("develop"));
    expect(roundState(none!, task())).toMatchObject({ word: "To review again", tone: "info" });

    const fresh = of("default", 3, { baseRef: "develop", round: 2 });
    const [one] = prRounds([...before, fresh], into("develop"));
    // Nor does the major point on the old diff count.
    expect(roundState(one!, task())).toMatchObject({ word: "1 of 2 reviewed", mark: "waiting" });
    expect(roundDetail(one!)).toBe("1 of 2 reviewers · no issues · commit a90b3f1");
    expect(one!.reviewers.map((r) => reviewerState(r, true).word).sort()).toEqual(["Clean", "To review again"]);
    expect(one!.reviewers.map((r) => reviewerNote(r, one!))).toContain(
      "round 1 of 3, read against main, to review again",
    );

    const both = [...before, fresh, of("second", 4, { baseRef: "develop", round: 2 })];
    expect(roundState(prRounds(both, into("develop"))[0]!, task()).word).toBe("Clean");
    // Back on the first branch, what was said of it stands again.
    expect(roundState(prRounds(both, into("main"))[0]!, task()).word).toBe("1 major");
    // And once there is a newer commit, this one is history, as it was reviewed.
    const pushed = prRounds([...before, reviewed({ head: B, round: 2 })], into("develop"));
    expect(pushed.map((r) => r.reviewers.map((x) => x.outdated))).toEqual([["main"], [null, null]]);
  });
});

describe("FYI points", () => {
  it("are said, and leave the review clean", () => {
    const [round] = prRounds([
      reviewed({ head: A, round: 1, with: { fyi: 3 } }),
      reviewed({ head: A, round: 1, slot: "second", major: 1, with: { fyi: 2 } }),
    ]);
    expect(round!.reviewers.map(verdictText)).toEqual(["3 FYI", "1 major, 2 FYI"]);
    expect(reviewerState(round!.reviewers[0]!, true).word).toBe("Clean");
    expect(roundDetail(round!)).toBe("2 reviewers · 1 major, 5 FYI · commit a90b3f1");
  });
});

describe("handOffFailed", () => {
  it("is over once it was retried", () => {
    const key = reviewHandoffKey("l1", A, "k");
    expect(handOffFailed(run({ status: "failed", dedupeKey: key }))).toBe(true);
    expect(handOffFailed(run({ status: "failed", dedupeKey: `retried:x:${key}` }))).toBe(false);
    expect(handOffFailed(run({ dedupeKey: key }))).toBe(false);
  });
});
