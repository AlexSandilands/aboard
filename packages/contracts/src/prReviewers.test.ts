import { describe, expect, it } from "vitest";
import {
  SAIL_REVIEW_PRS,
  DEFAULT_REVIEWER_SLOT,
  prReviewDedupeKey,
  prReviewsAtHead,
  type PrReviewRunOutput,
  type ResolvedReviewer,
} from "./reviews/prReview.ts";

const LINK = "link1";
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";

let nextId = 100;

/** A finished review by `slot` at `head`, as Review PRs leaves it on its run. */
function review(slot: string, head: string, over: Partial<PrReviewRunOutput> = {}) {
  const id = nextId++;
  const output: PrReviewRunOutput = {
    kind: "pr_review",
    linkId: LINK,
    prUrl: "https://github.com/acme/app/pull/7",
    headOid: head,
    round: 1,
    maxRounds: 3,
    reviewUrl: `https://github.com/acme/app/pull/7#pullrequestreview-${id}`,
    reviewId: id,
    counts: { blocking: 0, major: 0, minor: 0, nit: 0 },
    fyi: 0,
    threshold: "major",
    actionable: 0,
    handoff: "clean",
    ...(slot === DEFAULT_REVIEWER_SLOT && over.reviewer === undefined
      ? {}
      : { reviewer: { slotId: slot, provider: "claude-code", model: "opus" } }),
    ...over,
  };
  return {
    automation: SAIL_REVIEW_PRS,
    status: "succeeded" as const,
    dryRun: false,
    dedupeKey: prReviewDedupeKey(LINK, head, slot),
    output,
    model: null,
    error: null,
    summary: "",
  };
}

const fix = (n = 1) => ({
  actionable: n,
  handoff: "fix" as const,
  counts: { blocking: 0, major: n, minor: 0, nit: 0 },
});

const failed = (slot: string, head: string) => ({
  automation: SAIL_REVIEW_PRS,
  status: "failed" as const,
  dryRun: false,
  dedupeKey: prReviewDedupeKey(LINK, head, slot),
  output: null,
  model: null,
  error: null,
  summary: "",
});

const slots = (...list: Array<[string, number]>): ResolvedReviewer[] =>
  list.map(([id, rounds]) => ({ id, model: "inherit", rounds }));

describe("prReviewsAtHead", () => {
  it("waits for every reviewer before it has a verdict", () => {
    const runs = [review("a", H1, fix())];
    const at = prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 3]));
    expect(at.combined).toBeNull();
    expect(at.pending.map((r) => r.slot.id)).toEqual(["b"]);
  });

  it("takes no verdict from a run that failed or only tried it out, whatever it left behind", () => {
    const verdictOf = (over: object) =>
      prReviewsAtHead([{ ...review("a", H1), ...over }], LINK, H1, slots(["a", 3])).combined;
    expect(verdictOf({})?.handoff).toBe("clean");
    expect(verdictOf({ status: "failed" })).toBeNull();
    expect(verdictOf({ dryRun: true })).toBeNull();
  });

  it("waits for a reviewer whose last round is still running at an older head", () => {
    const running = { ...failed("b", H1), status: "running" as const };
    const runs = [review("a", H2), running, review("a", H1, fix())];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 3], ["b", 1]));
    expect(at.pending.map((r) => r.slot.id)).toEqual(["b"]);
    expect(at.combined).toBeNull();
  });

  it("keeps a reviewer out of rounds expected while its points for a person are unanswered", () => {
    const person = { actionable: 1, handoff: "needs_person" as const, needsPerson: ["Needs a person: sign-off"] };
    const runs = [review("a", H2), review("b", H1, { ...person, round: 1, maxRounds: 1 }), review("a", H1)];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 3], ["b", 1]));
    expect(at.reviewers.map((r) => r.slot.id)).toEqual(["a", "b"]);
    // b has no review here yet: Review PRs carries its verdict over a base merge, or asks the user, before a verdict.
    expect(at.combined).toBeNull();
    const carried = review("b", H2, { ...person, round: 1, maxRounds: 1, basis: "carried", carriedFrom: H1 });
    const after = prReviewsAtHead([carried, ...runs], LINK, H2, slots(["a", 3], ["b", 1]));
    expect(after.combined?.handoff).toBe("needs_person");
  });
});
