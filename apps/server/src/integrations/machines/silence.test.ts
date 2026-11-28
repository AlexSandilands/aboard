import { describe, expect, it } from "vitest";
import { CATCH_UP_MS, catchUp, COMING_UP_MAX_MS, createSilence } from "./silence.ts";

describe("a machine's silence", () => {
  it("counts each failed attempt up to its timeout, and the wait after it, never the clock between", () => {
    const clock = { now: 0 };
    const silence = createSilence({ graceMs: 60_000, now: () => clock.now });
    // The board slept for a day in this attempt: it counts for its ten-second timeout.
    clock.now = 24 * 60 * 60_000;
    expect(silence.failed({ startedAt: 0, capMs: 10_000, waitMs: 2_000, comingUp: false })).toBe(false);
    expect(silence.failed({ startedAt: clock.now, capMs: 10_000, waitMs: 40_000, comingUp: false })).toBe(false);
    expect(silence.failed({ startedAt: clock.now, capMs: 10_000, waitMs: 9_000, comingUp: false })).toBe(true);
    // An answer starts it again.
    silence.answered();
    expect(silence.failed({ startedAt: clock.now, capMs: 10_000, waitMs: 2_000, comingUp: false })).toBe(false);
  });

  it("counts attempts while the link makes its first try of its routes only towards the longer bound", () => {
    const silence = createSilence({ graceMs: 60_000, now: () => 0 });
    expect(silence.failed({ startedAt: 0, capMs: 0, waitMs: COMING_UP_MAX_MS - 1, comingUp: true })).toBe(false);
    expect(silence.failed({ startedAt: 0, capMs: 0, waitMs: 2, comingUp: true })).toBe(true);
  });
});

describe("catching up with a machine's log", () => {
  type Round = { more: boolean; error?: string | null; applied?: number; appliedLogId?: number };
  const deps = (pump: () => Promise<Round>) => {
    const clock = { now: 0 };
    const waits: number[] = [];
    const warned: string[] = [];
    const lines: string[] = [];
    return {
      clock,
      waits,
      warned,
      deps: {
        pump,
        now: () => clock.now,
        sleep: (ms: number) => {
          waits.push(ms);
          clock.now += ms;
          return Promise.resolve();
        },
        log: {
          warn: (message: string) => warned.push(message),
          info: (message: string) => lines.push(message),
        },
      },
      lines,
    };
  };

  it("reads until there is no more, asking again while the machine can't be reached", async () => {
    const answers: Array<() => Promise<{ more: boolean }>> = [
      () => Promise.reject(new Error("fetch failed")),
      () => Promise.resolve({ more: true }),
      () => Promise.resolve({ more: false }),
    ];
    const { deps: d, waits } = deps(() => answers.shift()!());
    expect(await catchUp(d, "m", "a run")).toBe(true);
    expect(waits).toEqual([2_000]);
  });

  it("stops at once at an entry it can't read: asking again won't get past it", async () => {
    let rounds = 0;
    const {
      deps: d,
      waits,
      warned,
    } = deps(() => {
      rounds += 1;
      return Promise.resolve({ more: true, error: "an entry of an unknown kind" });
    });
    expect(await catchUp(d, "m", "a run")).toBe(false);
    expect(rounds).toBe(1);
    expect(waits).toEqual([]);
    expect(warned[0]).toContain("an entry of an unknown kind");
  });

  it("logs what it read once, counting the rounds of a try that failed partway", async () => {
    const answers: Array<() => Promise<Round>> = [
      () => Promise.resolve({ more: true, applied: 3, appliedLogId: 8 }),
      () => Promise.reject(new Error("fetch failed")),
      () => Promise.resolve({ more: true, applied: 2, appliedLogId: 10 }),
      () => Promise.resolve({ more: false, applied: 1, appliedLogId: 11 }),
    ];
    const { deps: d, lines } = deps(() => answers.shift()!());
    expect(await catchUp(d, "m", "a run")).toBe(true);
    expect(lines).toEqual([
      "[machines] read the log for a run: 6 entries (after entry 5, now at 11) in 2s, after 1 failed try",
    ]);
  });

  it("gives up once the machine has been silent for its awake-time budget", async () => {
    const { deps: d, waits } = deps(() => Promise.reject(new Error("fetch failed")));
    expect(await catchUp(d, "m", "a run")).toBe(false);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(CATCH_UP_MS);
  });
});
