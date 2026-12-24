import { describe, expect, it } from "vitest";
import { DEFAULT_SAIL_ENGINE } from "./sail.ts";
import { boardLimitsOn, limitsOf } from "./sailLimits.ts";

const machine = { ...limitsOf(DEFAULT_SAIL_ENGINE), maxConcurrent: 3 };

describe("a board's limits on a machine of several boards", () => {
  it("follow the machine's while the board set none", () => {
    expect(boardLimitsOn(machine, null)).toEqual(machine);
    expect(boardLimitsOn(machine, {})).toEqual(machine);
  });

  it("are the board's number where lower, and never more than the machine's", () => {
    expect(boardLimitsOn(machine, { maxConcurrent: 1 })).toEqual({ maxConcurrent: 1 });
    expect(boardLimitsOn(machine, { maxConcurrent: 9 })).toEqual({ maxConcurrent: 3 });
  });
});
