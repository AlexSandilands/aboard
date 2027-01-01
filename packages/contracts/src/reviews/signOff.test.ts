import { describe, expect, it } from "vitest";
import type { PrReviewRunOutput } from "./prReview.ts";
import { notSignedOff, pointsToFix, signedOffOn, withSignOffs } from "./signOff.ts";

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
});
