import { describe, expect, it } from "vitest";
import { createHeldFreshness } from "./freshness.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 5, 10, minutes));

describe("held freshness", () => {
  it("counts booting as waking: nothing is settled until a round that began since reads the log through", () => {
    const f = createHeldFreshness(() => at(0));
    expect(f.settled("m")).toBe(false);
    f.round("m", at(1), "behind");
    expect(f.settled("m")).toBe(false);
    f.round("m", at(2), "caught_up");
    expect(f.settled("m")).toBe(true);
    // Another machine is judged by its own rounds.
    expect(f.settled("n")).toBe(false);
  });

  it("doesn't count a round that began before the wake, and settles on one that couldn't reach the machine", () => {
    const f = createHeldFreshness(() => at(0));
    f.round("m", at(1), "caught_up");
    f.woke(at(10));
    expect(f.settled("m")).toBe(false);
    // Began before the wake, ended after it: it may have read the log before the machine's night's work.
    f.round("m", at(9), "caught_up");
    expect(f.settled("m")).toBe(false);
    f.round("m", at(11), "unreachable");
    expect(f.settled("m")).toBe(true);
    // Reached again with more to read: it waits for the rest.
    f.round("m", at(12), "behind");
    expect(f.settled("m")).toBe(false);
  });

  it("keeps the round that began last when rounds overlap", () => {
    const f = createHeldFreshness(() => at(0));
    f.round("m", at(3), "behind");
    f.round("m", at(2), "caught_up");
    expect(f.settled("m")).toBe(false);
  });
});
