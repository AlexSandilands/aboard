import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSharedTimers, createTurns } from "../sharing.ts";
import { createUsageSweep, USAGE_SWEEP_MS } from "./usageSweep.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Two boards of one runner, whose sweeps last until they are ended. */
function twoBoards() {
  const timers = createSharedTimers();
  /** How many boards are on the shared timer. */
  const joined = { count: 0 };
  const every: typeof timers.every = (...args) => {
    const leave = timers.every(...args);
    joined.count += 1;
    return () => {
      joined.count -= 1;
      leave();
    };
  };
  const shared = { timers: { ...timers, every }, turns: createTurns() };
  const did: string[] = [];
  const board = (name: string) => {
    let end = () => {};
    const sweep = () => {
      did.push(`${name} starts`);
      return new Promise<void>((resolve) => {
        end = () => {
          did.push(`${name} ends`);
          resolve();
        };
      });
    };
    const usage = { sweep, stop: () => void did.push(`${name} stops`) };
    return { ...createUsageSweep(() => usage, { warn: vi.fn<Console["warn"]>() }, shared), end: () => end() };
  };
  return { did, joined, a: board("a"), b: board("b") };
}

describe("the usage sweeps of a runner's boards", () => {
  it("go one after another", async () => {
    const { did, a, b } = twoBoards();
    a.start();
    b.start();
    await vi.advanceTimersByTimeAsync(USAGE_SWEEP_MS - 1);
    expect(did).toEqual(["a starts"]);
    a.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(did).toEqual(["a starts", "a ends", "b starts"]);
    b.end();
    await vi.advanceTimersByTimeAsync(1);
    expect(did.slice(3)).toEqual(["b ends", "a starts"]);
    a.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(did.slice(5)).toEqual(["a ends", "b starts"]);
  });

  it("skip a board that left while it waited, whose database is closed", async () => {
    const { did, joined, a, b } = twoBoards();
    a.start();
    b.start();
    expect(joined.count).toBe(2);
    await vi.advanceTimersByTimeAsync(USAGE_SWEEP_MS - 1);
    b.stop();
    a.end();
    await vi.advanceTimersByTimeAsync(USAGE_SWEEP_MS);
    expect(did).toEqual(["a starts", "b stops", "a ends", "a starts"]);
    a.end();
    a.stop();
    // A tick after the stop does nothing, so a timer left running would only show here.
    expect(joined.count).toBe(0);
    const before = [...did];
    await vi.advanceTimersByTimeAsync(USAGE_SWEEP_MS * 2);
    expect(did).toEqual(before);
  });
});
