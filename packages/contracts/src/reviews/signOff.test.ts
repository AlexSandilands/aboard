import { describe, expect, it } from "vitest";
import type { PrReviewRunOutput } from "./prReview.ts";
import { besidesSignOff, notSignedOff, pointsToFix, signedOffOn, signOffReason, withSignOffs } from "./signOff.ts";

const COPY = "Needs a person: sign off the wording";
const PRICE = "Needs a person: decide the price";
const signed = (...requests: string[]) =>
  signedOffOn(
    requests.map((request) => ({ linkId: "l1", request, by: "user", at: "2026-12-30T00:00:00.000Z" })),
    "l1",
  );

const review = (over: Partial<PrReviewRunOutput> = {}): PrReviewRunOutput => ({
  kind: "pr_review",
  linkId: "l1",
  prUrl: "https://github.com/a/b/pull/1",
  headOid: "a1",
  round: 1,
  maxRounds: 3,
  reviewUrl: "https://github.com/a/b/pull/1#r1",
  reviewId: 1,
  counts: { blocking: 1, major: 0, minor: 0, nit: 0 },
  fyi: 0,
  threshold: "major",
  actionable: 1,
  handoff: "needs_person",
  needsPerson: [COPY],
  requests: 1,
  ...over,
});

describe("sign-offs", () => {
  it("know a request by its words, on its own pull request", () => {
    expect(notSignedOff(["needs a person:  Sign off the wording.", PRICE, PRICE], signed(COPY))).toEqual([PRICE]);
    expect(notSignedOff([`${COPY} of the footer`], signed(COPY))).toEqual([`${COPY} of the footer`]);
    expect(signedOffOn([{ linkId: "l2", request: COPY, by: "user", at: "" }], "l1").size).toBe(0);
  });

  it("make a review clean when nothing but signed-off requests is left", () => {
    expect(withSignOffs(review(), signed(COPY))).toMatchObject({ actionable: 0, handoff: "clean", needsPerson: [] });
    expect(withSignOffs(review(), signed(PRICE))).toEqual(review());
  });

  it("leave the findings and the other requests of a review", () => {
    const mixed = review({
      counts: { blocking: 2, major: 1, minor: 0, nit: 0 },
      actionable: 3,
      requests: 2,
      needsPerson: [COPY, PRICE],
      handoff: "fix",
    });
    const settled = withSignOffs(mixed, signed(COPY));
    expect(settled).toMatchObject({ actionable: 2, needsPerson: [PRICE], handoff: "fix" });
    expect(pointsToFix(settled)).toBe(1);
    expect(pointsToFix(withSignOffs(mixed, signed(COPY, PRICE)))).toBe(1);
  });

  it("hold an older review whose request may hide a finding, and settle one that had nothing else", () => {
    // `requests` is missing: a request rated minor isn't in `actionable`, so the one point there is a real finding.
    const { requests: _r, ...old } = review({ counts: { blocking: 0, major: 1, minor: 1, nit: 0 } });
    expect(withSignOffs(old, signed(COPY))).toMatchObject({ actionable: 1 });
    const { requests: _q, ...alone } = review();
    expect(withSignOffs(alone, signed(COPY))).toMatchObject({ actionable: 0, handoff: "clean" });
  });

  it("word why a merge waits without the marker", () => {
    const reason = signOffReason([COPY, PRICE]);
    expect(reason).toBe("a reviewer asks for the user's sign-off: sign off the wording; decide the price");
    expect(besidesSignOff(reason)).toBeNull();
    expect(besidesSignOff(`Review PRs found 2 points, and ${reason}`)).toBe("Review PRs found 2 points");
    expect(besidesSignOff("its checks are failing")).toBe("its checks are failing");
  });
});
