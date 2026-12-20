import { describe, expect, it } from "vitest";
import { checksWait, checksWaitText, shownChecksWait, type PrSnapshot } from "../index.ts";

const SEEN = Date.parse("2026-12-14T15:52:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const link = (over: Partial<PrSnapshot> = {}, syncedAt: number | null = SEEN) => ({
  createdAt: iso(SEEN - 60 * MINUTE),
  syncedAt: syncedAt === null ? null : iso(syncedAt),
  snapshot: {
    state: "open",
    title: "Add the thing",
    checks: "none",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef: "feat/thing",
    updatedAt: null,
    headSeenAt: iso(SEEN),
    ...over,
  } satisfies PrSnapshot,
});

describe("checksWait", () => {
  it("waits 10 minutes from when the head was first seen", () => {
    expect(checksWait(link(), SEEN)).toBe(SEEN + 10 * MINUTE);
    expect(checksWait(link(), SEEN + 10 * MINUTE - 1)).toBe(SEEN + 10 * MINUTE);
    expect(checksWait(link(), SEEN + 10 * MINUTE)).toBeNull();
  });

  it("waits 1 minute in a repository with no CI, and then for a read made after it", () => {
    const at = SEEN + MINUTE;
    expect(checksWait(link({ noCi: true }), SEEN)).toBe(at);
    expect(checksWait(link({ noCi: true }, at - 1), at + MINUTE)).toBe(at);
    expect(checksWait(link({ noCi: true }, null), at + MINUTE)).toBe(at);
    expect(checksWait(link({ noCi: true }, at), at)).toBeNull();
    // Without that read, the long wait still ends it.
    expect(checksWait(link({ noCi: true }), SEEN + 10 * MINUTE)).toBeNull();
  });

  it("isn't waiting once a check reports, or when the PR isn't open or was never read", () => {
    for (const checks of ["pending", "passing", "failing"] as const)
      expect(checksWait(link({ checks }), SEEN)).toBeNull();
    for (const state of ["draft", "merged", "closed"] as const) expect(checksWait(link({ state }), SEEN)).toBeNull();
    expect(checksWait({ ...link(), snapshot: null }, SEEN)).toBeNull();
  });

  it("counts from the link's creation for a snapshot stored before it held the time, or from what the caller knows", () => {
    const old = link({ headSeenAt: undefined });
    expect(checksWait(old, SEEN)).toBeNull();
    expect(checksWait(old, SEEN, SEEN)).toBe(SEEN + 10 * MINUTE);
  });
});

describe("shownChecksWait", () => {
  const task = { kind: "task", status: "review", autoMerge: true, integrationBranch: null } as const;

  it("shows for a task in Review that the board may merge", () => {
    const until = SEEN + 10 * MINUTE;
    expect(shownChecksWait(task, link(), SEEN)).toBe(until);
    expect(shownChecksWait({ ...task, autoMerge: null, integrationBranch: "epic/1-x" }, link(), SEEN)).toBe(until);
    expect(shownChecksWait({ ...task, autoMerge: null }, link(), SEEN)).toBeNull();
    expect(shownChecksWait({ ...task, autoMerge: false }, link(), SEEN)).toBeNull();
    expect(shownChecksWait({ ...task, status: "in_progress" }, link(), SEEN)).toBeNull();
    expect(shownChecksWait({ ...task, kind: "epic" }, link(), SEEN)).toBeNull();
  });

  it("goes when the time passes, even while the gate waits for one more read", () => {
    const at = SEEN + MINUTE;
    expect(shownChecksWait(task, link({ noCi: true }), at - 1)).toBe(at);
    expect(checksWait(link({ noCi: true }), at)).toBe(at);
    expect(shownChecksWait(task, link({ noCi: true }), at)).toBeNull();
  });

  it("is worded as passing, not merging", () => {
    expect(checksWaitText(new Date(2026, 11, 14, 16, 2).getTime())).toBe("No checks yet, passes at 16:02");
  });
});
