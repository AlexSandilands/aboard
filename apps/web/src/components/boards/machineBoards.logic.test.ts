import type { SailLimits } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardCell, boardRowNote, editMachineLimit, editOverride } from "./machineBoards.logic";

const totals: SailLimits = {
  maxConcurrent: 4,
  dailyRunCap: 40,
  dailySpendCapUsd: null,
  quietHours: { enabled: false, start: "22:00", end: "07:00" },
};

describe("the machine's table of boards", () => {
  it("shows a board's own value, or the machine's in gray", () => {
    expect(boardCell(null, totals, "maxConcurrent")).toEqual({ value: "", follows: true, placeholder: "4" });
    expect(boardCell({ maxConcurrent: 2 }, totals, "maxConcurrent")).toEqual({
      value: "2",
      follows: false,
      placeholder: "4",
    });
    expect(boardCell(null, totals, "dailySpendCapUsd").placeholder).toBe("No cap");
    expect(boardCell(null, totals, "quietHours").placeholder).toBe("None");
  });

  it("takes a board's own limit under the machine's, and an empty cell follows the machine again", () => {
    expect(editOverride(null, totals, "maxConcurrent", "2")).toEqual({ limits: { maxConcurrent: 2 } });
    expect(editOverride(null, totals, "maxConcurrent", "6")).toEqual({
      problem: "The machine's own limit is 4, so a board can't have more.",
    });
    // No cap on the machine: any amount is lower.
    expect(editOverride(null, totals, "dailySpendCapUsd", "12.5")).toEqual({ limits: { dailySpendCapUsd: 12.5 } });
    expect(editOverride({ maxConcurrent: 2 }, totals, "maxConcurrent", " ")).toEqual({ limits: null });
    expect(editOverride(null, totals, "dailyRunCap", "1.5")).toMatchObject({ problem: expect.any(String) });
  });

  it("reads quiet hours typed as two times, which replace the machine's", () => {
    expect(editOverride(null, totals, "quietHours", "18:00–8:00")).toEqual({
      limits: { quietHours: { enabled: true, start: "18:00", end: "08:00" } },
    });
    expect(editOverride(null, totals, "quietHours", "evenings")).toMatchObject({ problem: expect.any(String) });
  });

  it("changes the machine's own limits, where an empty cap is none and tasks at once needs a number", () => {
    expect(editMachineLimit("dailyRunCap", "")).toEqual({ input: { dailyRunCap: null } });
    expect(editMachineLimit("maxConcurrent", "")).toMatchObject({ problem: expect.any(String) });
    expect(editMachineLimit("maxConcurrent", "11")).toMatchObject({ problem: expect.any(String) });
    expect(editMachineLimit("quietHours", "")).toEqual({
      input: { quietHours: { enabled: false, start: "22:00", end: "07:00" } },
    });
  });

  it("says under a board what the machine does for it", () => {
    expect(boardRowNote(true, null)).toBe("Follows the machine");
    expect(boardRowNote(true, { maxConcurrent: 2, quietHours: { enabled: true, start: "18:00", end: "08:00" } })).toBe(
      "Own tasks at once, quiet hours",
    );
    expect(boardRowNote(false, null)).toContain("Takes nothing new");
  });
});
