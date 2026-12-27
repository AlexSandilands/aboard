import { describe, expect, it, vi } from "vitest";
import { createHeldFreshness, OFFLINE_AFTER_MS } from "./freshness.ts";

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

  it("doesn't count a round that began before the wake", () => {
    const f = createHeldFreshness(() => at(0));
    f.round("m", at(1), "caught_up");
    f.woke(at(10));
    expect(f.settled("m")).toBe(false);
    // Began before the wake, ended after it: it may have read the log before the machine's night's work.
    f.round("m", at(9), "caught_up");
    expect(f.settled("m")).toBe(false);
    f.round("m", at(11), "caught_up");
    expect(f.settled("m")).toBe(true);
  });

  it("counts a machine offline only once every round since the wake has failed for a while", () => {
    let clock = at(0);
    const f = createHeldFreshness(() => clock);
    // Out of reach before the wake as well: the wait starts at the wake, not at the first failure.
    f.round("m", at(-30), "unreachable");
    f.woke(at(10));
    clock = at(10);
    f.round("m", at(10), "unreachable");
    // Just woken: the link may only be coming back.
    expect(f.settled("m")).toBe(false);
    clock = new Date(at(10).getTime() + OFFLINE_AFTER_MS - 1);
    f.round("m", clock, "unreachable");
    expect(f.settled("m")).toBe(false);
    clock = new Date(at(10).getTime() + OFFLINE_AFTER_MS);
    expect(f.settled("m")).toBe(true);
    // Reached again with more to read: it waits for the rest, and a failure after that waits afresh.
    f.round("m", clock, "behind");
    expect(f.settled("m")).toBe(false);
    f.round("m", new Date(clock.getTime() + 1), "unreachable");
    expect(f.settled("m")).toBe(false);
  });

  it("keeps the round that began last when rounds overlap", () => {
    const f = createHeldFreshness(() => at(0));
    f.round("m", at(3), "behind");
    f.round("m", at(2), "caught_up");
    expect(f.settled("m")).toBe(false);
  });

  it("tells once when a machine's tasks can be judged, and again after each wake", () => {
    let clock = at(0);
    const settled = vi.fn<() => void>();
    const f = createHeldFreshness(() => clock, settled);
    f.round("m", at(1), "behind");
    expect(settled).not.toHaveBeenCalled();
    f.round("m", at(2), "caught_up");
    f.round("m", at(3), "caught_up");
    expect(settled).toHaveBeenCalledTimes(1);
    f.woke(at(10));
    f.round("m", at(10), "unreachable");
    expect(settled).toHaveBeenCalledTimes(1);
    // Offline by now, so what is known of it is all there is.
    clock = new Date(at(10).getTime() + OFFLINE_AFTER_MS);
    f.round("m", clock, "unreachable");
    expect(settled).toHaveBeenCalledTimes(2);
  });
});
