import { describe, expect, it } from "vitest";
import {
  AUTOPILOT_REVIEW_PRS,
  DEFAULT_REVIEWER_SLOT,
  REVIEW_ROUNDS_USED_UP,
  configuredReviewers,
  currentPrReview,
  parseReviewKey,
  prReviewDedupeKey,
  prReviewsAtHead,
  resolvePrReviewers,
  reviewerRounds,
  reviewRunGaveUp,
  type PrReviewRunOutput,
  type ResolvedReviewer,
} from "./prReview.ts";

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
    automation: AUTOPILOT_REVIEW_PRS,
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
  automation: AUTOPILOT_REVIEW_PRS,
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

describe("reviewer slots", () => {
  it("runs one default reviewer on the automation's Model when none are listed", () => {
    expect(configuredReviewers({ modelChoice: { tier: "deep" }, rounds: 4 })).toEqual([
      { id: DEFAULT_REVIEWER_SLOT, model: { tier: "deep" }, rounds: 4 },
    ]);
  });

  it("takes each reviewer's own rounds, else the automation's, and drops repeated ids", () => {
    const listed = [
      { id: DEFAULT_REVIEWER_SLOT, model: "inherit", rounds: null },
      { id: "codex", model: { provider: "codex", model: "gpt-5.5" }, rounds: 1 },
      { id: "codex", model: "inherit", rounds: 2 },
    ];
    expect(configuredReviewers({ reviewers: listed, rounds: 3 }).map((s) => [s.id, s.rounds])).toEqual([
      [DEFAULT_REVIEWER_SLOT, 3],
      ["codex", 1],
    ]);
  });

  it("runs the first reviewerCount, or what the task asks for", () => {
    const config = {
      reviewers: [
        { id: "a", model: { tier: "deep" }, rounds: null },
        { id: "b", model: { provider: "codex", model: "gpt-5.5" }, rounds: 1 },
        { id: "c", model: { tier: "light" }, rounds: null },
      ],
      reviewerCount: 2,
      rounds: 3,
    };
    expect(resolvePrReviewers(null, config).map((s) => s.id)).toEqual(["a", "b"]);
    expect(resolvePrReviewers({ prReviewers: null }, config).map((s) => s.id)).toEqual(["a", "b"]);
    expect(resolvePrReviewers({ prReviewers: { count: 3 } }, config).map((s) => s.id)).toEqual(["a", "b", "c"]);
    // More than are listed: only those there are.
    expect(resolvePrReviewers({ prReviewers: { count: 5 } }, { reviewerCount: 1 })).toHaveLength(1);
    // Chosen models reuse a listed reviewer's id where the model matches, all on the automation's rounds.
    const chosen = resolvePrReviewers(
      { prReviewers: { models: [{ provider: "codex", model: "gpt-5.5" }, { tier: "standard" }] } },
      config,
    );
    expect(chosen.map((s) => s.rounds)).toEqual([3, 3]);
    expect(chosen[0]!.id).toBe("b");
    expect(chosen[1]!.id).toMatch(/^t[0-9a-z]+$/);
  });

  it("keeps a picked model's id wherever it sits, and numbers the same model picked twice", () => {
    const light = { tier: "light" } as const;
    const standard = { tier: "standard" } as const;
    const both = resolvePrReviewers({ prReviewers: { models: [light, standard] } }, {});
    const after = resolvePrReviewers({ prReviewers: { models: [standard] } }, {});
    expect(after[0]!.id).toBe(both[1]!.id);
    expect(after[0]!.id).toMatch(/^[a-z0-9][a-z0-9-]{0,23}$/);
    const twice = resolvePrReviewers({ prReviewers: { models: [light, light] } }, {});
    expect(twice[1]!.id).toBe(`${twice[0]!.id}-2`);
  });

  it("keys the default reviewer as before and the others after an @", () => {
    expect(prReviewDedupeKey(LINK, H1)).toBe(`review:pr:${LINK}:${H1}`);
    expect(prReviewDedupeKey(LINK, H1, "codex")).toBe(`review:pr:${LINK}:${H1}@codex`);
    expect(parseReviewKey(`review:pr:${LINK}:${H1}@codex:2`, LINK)).toEqual({ headOid: H1, slotId: "codex" });
    expect(parseReviewKey(`review:pr:${LINK}:${H1}:2`, LINK)).toEqual({ headOid: H1, slotId: DEFAULT_REVIEWER_SLOT });
    expect(parseReviewKey(`review:pr:other:${H1}`, LINK)).toBeNull();
  });
});

describe("prReviewsAtHead", () => {
  it("reads one reviewer as currentPrReview did, legacy runs included", () => {
    const runs = [review(DEFAULT_REVIEWER_SLOT, H1, fix(2))];
    const at = prReviewsAtHead(runs, LINK, H1, slots([DEFAULT_REVIEWER_SLOT, 3]));
    expect(at.combined?.handoff).toBe("fix");
    expect(at.combined?.key).toBe(`review@${runs[0]!.output.reviewId}`);
    expect(at.combined?.reviews).toEqual([currentPrReview(runs, LINK, H1)]);
  });

  it("waits for every reviewer before it has a verdict", () => {
    const runs = [review("a", H1, fix())];
    const at = prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 3]));
    expect(at.combined).toBeNull();
    expect(at.pending.map((r) => r.slot.id)).toEqual(["b"]);
  });

  it("asks for a fix when either reviewer found points, and keys on both reviews", () => {
    const a = review("a", H1, fix());
    const b = review("b", H1);
    const at = prReviewsAtHead([b, a], LINK, H1, slots(["a", 3], ["b", 3]));
    expect(at.combined?.handoff).toBe("fix");
    expect(at.combined?.toFix).toEqual([a.output]);
    expect(at.combined?.reviews).toEqual([a.output, b.output]);
    expect(at.combined?.key).toBe(
      `review@${[a.output.reviewId, b.output.reviewId]
        .map(String)
        .sort((x, y) => x.localeCompare(y))
        .join(",")}`,
    );
  });

  it("drops a reviewer that used its rounds, unless it reviewed this head", () => {
    const runs = [review("a", H2), review("b", H1, { round: 1, maxRounds: 1 }), review("a", H1)];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 3], ["b", 1]));
    expect(at.reviewers.map((r) => r.slot.id)).toEqual(["a"]);
    expect(at.combined?.handoff).toBe("clean");
    // At its own head it still counts.
    expect(prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 1])).reviewers.map((r) => r.slot.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("waits for a reviewer whose last round is still running at this head", () => {
    const running = { ...failed("b", H1), status: "running" as const };
    const runs = [running, review("a", H1, fix())];
    const at = prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 1]));
    expect(at.pending.map((r) => r.slot.id)).toEqual(["b"]);
    expect(at.combined).toBeNull();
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

  it("fixes a last-round reviewer's points while another reviewer will look again", () => {
    const runs = [review("b", H1, { ...fix(), round: 1, maxRounds: 1, handoff: "gave_up" }), review("a", H1)];
    expect(prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 1])).combined?.handoff).toBe("fix");
  });

  it("gives up only when no reviewer has a round left", () => {
    const runs = [
      review("b", H1, { ...fix(), round: 1, maxRounds: 1, handoff: "gave_up" }),
      review("a", H1, { round: 3, maxRounds: 3 }),
    ];
    expect(prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 1])).combined?.handoff).toBe("gave_up");
  });

  it("collects the points for a person from every reviewer, once each", () => {
    const person = { actionable: 1, handoff: "needs_person" as const, needsPerson: ["Needs a person: sign-off"] };
    const runs = [
      review("a", H1, person),
      review("b", H1, { ...person, needsPerson: ["Needs a person: sign-off", "Needs a person: naming"] }),
    ];
    const combined = prReviewsAtHead(runs, LINK, H1, slots(["a", 3], ["b", 3])).combined!;
    expect(combined.handoff).toBe("needs_person");
    expect(combined.needsPerson).toEqual(["Needs a person: sign-off", "Needs a person: naming"]);
    expect(combined.toFix).toEqual([]);
  });

  it("acts on the reviews that finished when one reviewer failed, and holds that one as stopped", () => {
    const a = review("a", H1, fix());
    const at = prReviewsAtHead([failed("b", H1), a], LINK, H1, slots(["a", 3], ["b", 3]));
    expect(at.stopped.map((r) => r.slot.id)).toEqual(["b"]);
    expect(at.combined?.toFix).toEqual([a.output]);
  });

  it("says what a failed reviewer ran on and why, on one short line", () => {
    const model = { provider: "antigravity", model: "gemini-3", effort: null, source: "automation" };
    const stopOf = (over: { error?: string | null; model?: typeof model | null }) =>
      prReviewsAtHead([{ ...failed("b", H1), ...over }, review("a", H1)], LINK, H1, slots(["a", 3], ["b", 3]))
        .reviewers;
    const [done, stopped] = stopOf({ model, error: "\nAuthentication required.\n    at session/new" });
    expect(done!.stop).toBeNull();
    expect(stopped!.stop).toEqual({ failed: true, reviewer: model, reason: "Authentication required" });
    expect(stopOf({ error: "x".repeat(500) })[1]!.stop!.reason).toBe(`${"x".repeat(160)}…`);
    expect(stopOf({ error: `${"x".repeat(150)} and the rest` })[1]!.stop!.reason).toBe(`${"x".repeat(150)} and the…`);
    expect(stopOf({})[1]!.stop).toEqual({ failed: true, reviewer: null, reason: null });
  });

  it("says why a reviewer stopped for the user, named by its last review when the run ran nothing", () => {
    const notice = {
      ...failed("b", H2),
      status: "skipped" as const,
      summary: "PR #7 changed after its last round",
      output: { [REVIEW_ROUNDS_USED_UP]: true, linkId: LINK },
    };
    const runs = [notice, review("a", H2), review("b", H1, fix())];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 3], ["b", 1]));
    expect(at.stopped.map((r) => r.stop)).toEqual([
      {
        failed: false,
        reviewer: { slotId: "b", provider: "claude-code", model: "opus" },
        reason: "PR #7 changed after its last round",
      },
    ]);
  });

  it("counts a carried verdict at the new head, without using a round", () => {
    const first = review("a", H1, fix());
    const carried = review("a", H2, { ...fix(), reviewId: first.output.reviewId, basis: "carried", carriedFrom: H1 });
    const runs = [carried, first];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 3]));
    expect(at.combined?.handoff).toBe("fix");
    expect(reviewerRounds(runs, LINK, { id: "a", rounds: 3 }, H2).used).toBe(1);
  });

  it("keeps the first reviewer expected, and any with points open, when none has rounds left", () => {
    const runs = [
      review("b", H1, { ...fix(), round: 1, maxRounds: 1, handoff: "gave_up" }),
      review("a", H1, { round: 1, maxRounds: 1 }),
    ];
    const at = prReviewsAtHead(runs, LINK, H2, slots(["a", 1], ["b", 1], ["c", 1]));
    // c never reviewed, so has its round: it alone is expected.
    expect(at.reviewers.map((r) => r.slot.id)).toEqual(["c"]);
    const out = prReviewsAtHead(runs, LINK, H2, slots(["a", 1], ["b", 1]));
    expect(out.reviewers.map((r) => r.slot.id)).toEqual(["a", "b"]);
    expect(out.combined).toBeNull();
  });

  it("grants a round to the reviewer whose rounds-used-up notice was retried at this head", () => {
    const notice = {
      automation: AUTOPILOT_REVIEW_PRS,
      status: "skipped" as const,
      dryRun: false,
      dedupeKey: `retried:run9:${prReviewDedupeKey(LINK, H2, "b")}`,
      output: { [REVIEW_ROUNDS_USED_UP]: true },
    };
    const runs = [notice, review("b", H1, { round: 1, maxRounds: 1 })];
    expect(reviewerRounds(runs, LINK, { id: "b", rounds: 1 }, H2).maxRounds).toBe(2);
    expect(reviewerRounds(runs, LINK, { id: "b", rounds: 1 }, H1).maxRounds).toBe(1);
  });
});

describe("reviewRunGaveUp", () => {
  it("counts a lone reviewer giving up, or several reviewers' hand-off, never one of several on its last round", () => {
    const gaveUp = { handoff: "gave_up" as const, actionable: 1, round: 3, maxRounds: 3 };
    expect(reviewRunGaveUp(review(DEFAULT_REVIEWER_SLOT, H1, gaveUp))).toBe(true);
    expect(reviewRunGaveUp(review("b", H1, { ...gaveUp, reviewers: 2 }))).toBe(false);
    const handoff = (handoffValue: "gave_up" | "fix") => ({
      automation: AUTOPILOT_REVIEW_PRS,
      status: "succeeded" as const,
      dryRun: false,
      output: { kind: "review_handoff", linkId: LINK, headOid: H1, handoff: handoffValue, reviewers: 2 },
    });
    expect(reviewRunGaveUp(handoff("gave_up"))).toBe(true);
    expect(reviewRunGaveUp(handoff("fix"))).toBe(false);
  });
});
