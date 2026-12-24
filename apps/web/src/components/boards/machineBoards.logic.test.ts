import { describe, expect, it } from "vitest";
import { boardCell, boardRowNote, editMachineLimit, editOverride } from "./machineBoards.logic";

const machine = { maxConcurrent: 4 };

describe("the machine's table of boards", () => {
  it("shows a board's own number, or the machine's in gray", () => {
    expect(boardCell(null, machine)).toEqual({ value: "", follows: true, placeholder: "4" });
    expect(boardCell({ maxConcurrent: 2 }, machine)).toEqual({ value: "2", follows: false, placeholder: "4" });
  });

  it("takes a board's own limit under the machine's, and an empty cell follows the machine again", () => {
    expect(editOverride(machine, "2")).toEqual({ limits: { maxConcurrent: 2 } });
    expect(editOverride(machine, "6")).toEqual({
      problem: "The machine's own limit is 4, so a board can't have more.",
    });
    expect(editOverride(machine, " ")).toEqual({ limits: null });
    expect(editOverride(machine, "1.5")).toMatchObject({ problem: expect.any(String) });
  });

  it("changes the machine's own limit, which always needs a number", () => {
    expect(editMachineLimit(" 3 ")).toEqual({ input: { maxConcurrent: 3 } });
    for (const text of ["", "0", "two", "11"]) {
      expect(editMachineLimit(text)).toMatchObject({ problem: expect.any(String) });
    }
  });

  it("says under a board what the machine does for it", () => {
    expect(boardRowNote(true, null)).toBe("Follows the machine");
    expect(boardRowNote(true, { maxConcurrent: 2 })).toBe("Own limit");
    expect(boardRowNote(false, null)).toContain("Takes nothing new");
  });
});
