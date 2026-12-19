import { DEFAULT_SAIL_ENGINE, limitsOf } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { roomOnMachine } from "./limits.ts";

const totals = (maxConcurrent: number) => ({ ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent });
const share = (maxConcurrent: number, active: number, waiting = 0) => ({
  totals: totals(maxConcurrent),
  active,
  started: 0,
  spendUsd: 0,
  waiting,
});

describe("the room a board has on a machine of several boards", () => {
  it("is everything left while no other board waits", () => {
    expect(roomOnMachine(null, 5)).toBe(Number.POSITIVE_INFINITY);
    expect(roomOnMachine(share(4, 1), 2)).toBe(1);
    expect(roomOnMachine(share(4, 0), 0)).toBe(4);
  });

  it("is at most a board's share while others wait, so the one with fewer at work goes first", () => {
    // Four slots, two boards: the busy one holds two and waits for the other to take its two.
    expect(roomOnMachine(share(4, 0, 1), 2)).toBe(0);
    expect(roomOnMachine(share(4, 2, 1), 0)).toBe(2);
    // Three slots: the shares round up, and what is free still caps them.
    expect(roomOnMachine(share(3, 2, 1), 1)).toBe(0);
    expect(roomOnMachine(share(3, 1, 1), 1)).toBe(1);
  });

  it("is none when the limit was lowered below what is at work, which finishes", () => {
    expect(roomOnMachine(share(1, 1), 1)).toBe(0);
    expect(roomOnMachine(share(1, 0, 2), 3)).toBe(0);
  });
});
