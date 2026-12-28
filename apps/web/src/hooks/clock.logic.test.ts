import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClock } from "./clock.logic";

describe("createClock", () => {
  let hidden = false;
  let changed: (() => void) | null = null;
  const show = (visible: boolean) => {
    hidden = !visible;
    changed?.();
  };
  const make = () =>
    createClock({
      everyMs: 1000,
      hidden: () => hidden,
      onVisibility: (listener) => {
        changed = listener;
        return () => (changed = null);
      },
    });

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    hidden = false;
    changed = null;
  });
  afterEach(() => vi.useRealTimers());

  it("moves on for everyone who follows it, with one timer", () => {
    const clock = make();
    const [a, b] = [vi.fn<() => void>(), vi.fn<() => void>()];
    clock.subscribe(a);
    clock.subscribe(b);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1500);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(clock.now()).toBe(1000);
  });

  it("stands still on a hidden page, and is right again as it is shown", () => {
    const clock = make();
    const follower = vi.fn<() => void>();
    clock.subscribe(follower);
    show(false);
    vi.advanceTimersByTime(60_000);
    expect(follower).not.toHaveBeenCalled();
    show(true);
    expect(follower).toHaveBeenCalledTimes(1);
    expect(clock.now()).toBe(60_000);
    vi.advanceTimersByTime(1000);
    expect(clock.now()).toBe(61_000);
  });

  it("stops once nobody follows it, and starts from the right time again", () => {
    const clock = make();
    clock.subscribe(() => {})();
    expect(vi.getTimerCount()).toBe(0);
    expect(changed).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(clock.now()).toBe(60_000);
  });
});
