import { describe, expect, it } from "vitest";
import { checksWait, type PrSnapshot } from "../index.ts";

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
});
