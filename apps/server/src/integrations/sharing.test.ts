import { afterEach, describe, expect, it, vi } from "vitest";
import { createGathering, createJoinedReads, createSharedTimers, createTurns, untilShared } from "./sharing.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shared timers", () => {
  it("runs one timer for every job of a name, from the first to the last", () => {
    vi.useFakeTimers();
    const timers = createSharedTimers();
    const ran: string[] = [];
    const leaveA = timers.every("poll", 1000, () => ran.push("a"));
    vi.advanceTimersByTime(600);
    const leaveB = timers.every("poll", 1000, () => ran.push("b"));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(400);
    expect(ran).toEqual(["a", "b"]);
    leaveA();
    // Leaving twice takes nobody else's place.
    leaveA();
    vi.advanceTimersByTime(1000);
    expect(ran).toEqual(["a", "b", "b"]);
    leaveB();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs the other jobs when one throws", () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const timers = createSharedTimers();
    const after = vi.fn<() => void>();
    timers.every("poll", 1000, () => {
      throw new Error("closed");
    });
    timers.every("poll", 1000, after);
    vi.advanceTimersByTime(1000);
    expect(after).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("joined reads", () => {
  it("reads once for who asks in one turn, and at once again for who asks while that goes on", async () => {
    const join = createJoinedReads<number>();
    const ends: Array<() => void> = [];
    const read = () => {
      const n = ends.length + 1;
      return new Promise<number>((resolve) => ends.push(() => resolve(n)));
    };
    const [a, b] = [join("t3", read), join("t3", read)];
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    // It started before these asked, so its answer may be older than their question. Theirs doesn't wait for it.
    const [c, d] = [join("t3", read), join("t3", read)];
    const other = join("elsewhere", read);
    await vi.waitFor(() => expect(ends).toHaveLength(3));
    ends[1]!();
    ends[2]!();
    expect(await Promise.all([c, d, other])).toEqual([2, 2, 3]);
    ends[0]!();
    expect(await Promise.all([a, b])).toEqual([1, 1]);
  });

  it("tells everyone who joined of a failure, and reads again after it", async () => {
    const join = createJoinedReads<number>();
    const failing = () => Promise.reject(new Error("down"));
    const both = await Promise.allSettled([join("t3", failing), join("t3", failing)]);
    expect(both.map((one) => one.status)).toEqual(["rejected", "rejected"]);
    expect(await join("t3", async () => 2)).toBe(2);
  });
});

describe("gathering", () => {
  it("lets those who come soon after the first go on in one turn, and the next start anew", async () => {
    vi.useFakeTimers();
    const gathered = createGathering(100);
    const join = createJoinedReads<number>();
    let reads = 0;
    const ask = () => gathered().then(() => join("t3", async () => ++reads));
    const first = ask();
    await vi.advanceTimersByTimeAsync(99);
    const second = ask();
    await vi.advanceTimersByTimeAsync(1);
    const third = ask();
    expect(await Promise.all([first, second])).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(100);
    expect(await third).toBe(2);
  });
});

describe("a wait that ends with the others", () => {
  it("ends on the same moment whenever it began", () => {
    for (const began of [80_000, 80_001, 83_000, 87_000]) expect(began + untilShared(8000, began)).toBe(88_000);
  });

  it("goes on to the next one when the timer fired a moment early", () => {
    expect(87_999 + untilShared(8000, 87_999)).toBe(96_000);
  });
});

describe("turns", () => {
  it("runs one job at a time, in order, and goes on after one that fails", async () => {
    const turns = createTurns();
    const log: string[] = [];
    const job =
      (name: string, fails = false) =>
      async () => {
        log.push(`${name} starts`);
        await Promise.resolve();
        log.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      };
    const all = await Promise.allSettled([turns(job("a", true)), turns(job("b"))]);
    expect(log).toEqual(["a starts", "a ends", "b starts", "b ends"]);
    expect(all[1]).toEqual({ status: "fulfilled", value: "b" });
  });
});
