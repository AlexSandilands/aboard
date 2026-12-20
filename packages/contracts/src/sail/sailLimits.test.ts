import { describe, expect, it } from "vitest";
import { DEFAULT_SAIL_ENGINE } from "./sail.ts";
import { boardLimitsOn, limitsOf } from "./sailLimits.ts";

const machine = { ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent: 3, dailyRunCap: 20, dailySpendCapUsd: null };

describe("a board's limits on a machine of several boards", () => {
  it("follow the machine's while the board set none", () => {
    expect(boardLimitsOn(machine, null)).toEqual(machine);
    expect(boardLimitsOn(machine, {})).toEqual(machine);
  });

  it("are the board's numbers where lower, and never more than the machine's", () => {
    expect(boardLimitsOn(machine, { maxConcurrent: 1, dailyRunCap: 50, dailySpendCapUsd: 5 })).toMatchObject({
      maxConcurrent: 1,
      dailyRunCap: 20,
      dailySpendCapUsd: 5,
    });
    // No cap of the board's is the machine's.
    expect(boardLimitsOn(machine, { dailyRunCap: null }).dailyRunCap).toBe(20);
  });

  it("have the board's own quiet hours instead of the machine's", () => {
    const evenings = { enabled: true, start: "18:00", end: "08:00" };
    expect(
      boardLimitsOn(
        { ...machine, quietHours: { enabled: true, start: "23:00", end: "06:00" } },
        { quietHours: evenings },
      ).quietHours,
    ).toEqual(evenings);
  });
});
