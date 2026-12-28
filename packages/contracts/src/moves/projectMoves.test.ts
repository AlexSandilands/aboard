import { describe, expect, it } from "vitest";
import { movedAwayMessage, movedAwayText, movedFromLine, movedFromText, type MovedAway } from "./projectMoves.ts";

const pointer: MovedAway = {
  taskId: "t-1",
  number: 12,
  numberPrefix: "",
  title: "Ship",
  board: { id: "k3f9x2ab", name: "Personal" },
  toNumber: 57,
  toNumberPrefix: "",
  at: "2026-12-15T10:00:00.000Z",
};
const now = {
  boardId: "k3f9x2ab",
  boardName: "Home",
  taskId: "t-1",
  number: 58,
  numberPrefix: "",
  path: "/b/k3f9x2ab/?task=t-1",
};

describe("where a task moved", () => {
  it("says it went with its project", () => {
    expect(movedAwayMessage({ pointer, now })).toBe('#12 moved with its project to the board "Home", where it is #58.');
    expect(movedAwayText(pointer)).toBe('#12 moved with its project to the board "Personal", as #57, on 2026-12-15.');
    expect(movedFromLine({ board: "Main", number: 12, numberPrefix: "", at: pointer.at })).toBe(
      'Was #12 on the board "Main" until it moved here with its project on 2026-12-15.',
    );
  });

  it("says nothing of a project for a task that moved alone", () => {
    const alone = { ...pointer, alone: true };
    expect(movedAwayMessage({ pointer: alone, now })).toBe('#12 moved to the board "Home", where it is #58.');
    expect(movedAwayMessage({ pointer: alone, now: null })).toBe(movedAwayText(alone));
    expect(movedAwayText(alone)).toBe('#12 moved to the board "Personal", as #57, on 2026-12-15.');
    const from = { board: "Main", number: 12, numberPrefix: "", at: pointer.at, alone: true };
    expect(movedFromLine(from)).toBe('Was #12 on the board "Main" until it moved here on 2026-12-15.');
    expect(movedFromText(from)).toBe("was #12 on Main");
  });
});
