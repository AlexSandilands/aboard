import { describe, expect, it } from "vitest";
import {
  deriveReviewSummary,
  reviewBadgeLabel,
  reviewWantsAnotherRound,
  type FindingSeverity,
  type FindingStatus,
  type ReviewRoundStatus,
} from "./reviews.ts";

const round = (n: number, status: ReviewRoundStatus = "submitted", cycle = 1, reviewer: string | null = "agent") => ({
  round: n,
  cycle,
  status,
  reviewer,
});
const finding = (n: number, severity: FindingSeverity, status: FindingStatus = "open", resolvedAt?: string) => ({
  round: n,
  severity,
  status,
  resolvedAt: resolvedAt ?? null,
});

describe("deriveReviewSummary", () => {
  it("asks for changes while blocking or major findings are open and rounds remain", () => {
    const summary = deriveReviewSummary([round(1)], [finding(1, "blocking"), finding(1, "minor")], 3);
    expect(summary).toEqual({
      state: "changes_requested",
      round: 1,
      maxRounds: 3,
      open: { blocking: 1, major: 0, minor: 1, nit: 0 },
      byBoard: false,
      verifiedOnPr: false,
    });
    expect(reviewWantsAnotherRound(summary)).toBe(true);
    expect(reviewBadgeLabel(summary!)).toBe("1 open");
  });

  it("is fixed, not clean, when the latest round's gating findings were resolved but not re-reviewed", () => {
    const summary = deriveReviewSummary(
      [round(1)],
      [finding(1, "blocking", "fixed"), finding(1, "major", "wont_fix")],
      3,
    );
    expect(summary?.state).toBe("fixed");
    expect(reviewWantsAnotherRound(summary)).toBe(true);
  });

  it("is clean when the latest round raised nothing gating and nothing gating is open", () => {
    const findings = [finding(1, "blocking", "fixed"), finding(2, "nit"), finding(2, "minor")];
    const summary = deriveReviewSummary([round(1), round(2)], findings, 3);
    expect(summary?.state).toBe("clean");
    expect(summary?.open).toEqual({ blocking: 0, major: 0, minor: 1, nit: 1 });
  });
});

describe("a fixed round at the round limit", () => {
  const rounds = [round(1), round(2), round(3)];
  const fixedAt = "2026-01-01T10:00:00.000Z";

  it("waits for the newest fix: a PR review between two fixes verifies neither", () => {
    const findings = [
      finding(3, "major", "fixed", fixedAt),
      finding(3, "blocking", "wont_fix", "2026-01-01T10:10:00.000Z"),
    ];
    expect(deriveReviewSummary(rounds, findings, 3, "2026-01-01T10:05:00.000Z")?.state).toBe("fixed");
  });
});
