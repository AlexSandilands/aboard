import { afterEach, describe, expect, it, vi } from "vitest";
import { createJoinedReads, createSharedTimers, createTurns } from "./sharing.ts";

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
  it("reads once for who asks before it starts, and again for who asks while it runs", async () => {
    const join = createJoinedReads<number>();
    let reads = 0;
    const ends: Array<() => void> = [];
    const read = () => {
      const n = ++reads;
      return new Promise<number>((resolve) => ends.push(() => resolve(n)));
    };
    const [a, b] = [join("t3", read), join("t3", read)];
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    // It started before these asked, so its answer may be older than their question.
    const [c, d] = [join("t3", read), join("t3", read)];
    const other = join("elsewhere", read);
    await vi.waitFor(() => expect(ends).toHaveLength(2));
    ends[0]!();
    ends[1]!();
    expect(await Promise.all([a, b, other])).toEqual([1, 1, 2]);
    await vi.waitFor(() => expect(ends).toHaveLength(3));
    ends[2]!();
    expect(await Promise.all([c, d])).toEqual([3, 3]);
  });

  it("tells everyone who joined of a failure, and reads again after it", async () => {
    const join = createJoinedReads<number>();
    const failing = () => Promise.reject(new Error("down"));
    const both = await Promise.allSettled([join("t3", failing), join("t3", failing)]);
    expect(both.map((one) => one.status)).toEqual(["rejected", "rejected"]);
    expect(await join("t3", async () => 2)).toBe(2);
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
