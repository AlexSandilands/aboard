import type { BackupDiffTask, MovedAway } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { movedAwayBoards, movedAwayNote, movedAwayWarning, replacedLine } from "./restoreDialog.logic";

const moved = (board: string, toNumber = 57): MovedAway => ({
  taskId: `t-${toNumber}`,
  number: 12,
  numberPrefix: "",
  title: "Build it",
  board: { id: board.toLowerCase(), name: board },
  toNumber,
  toNumberPrefix: "",
  at: "2026-12-15T10:00:00.000Z",
});

const task = (movedAway: MovedAway | null): BackupDiffTask => ({
  number: 12,
  taskId: "t",
  title: "Build it",
  status: "planned",
  kind: "task",
  projectName: "App",
  projectOnBoard: false,
  change: "missing",
  movedAway,
});

describe("what a restore of the whole board replaces", () => {
  it("is all it has when it is the only board, and nothing it shares when there are others", () => {
    expect(replacedLine(false, " (3 tasks; the board has 4)")).toMatch(
      /template, automation and setting on this board with the backup's \(3 tasks; the board has 4\)\./,
    );
    expect(replacedLine(true, "")).toMatch(/Settings, automations and skills stay as they are/);
  });
});

describe("tasks that moved to another board since the backup", () => {
  it("says where a task is now", () => {
    expect(movedAwayNote(moved("Personal"))).toBe(
      "Moved with its project to Personal as #57, so it is restored there, not here.",
    );
  });

  it("counts them by board, most first", () => {
    const boards = movedAwayBoards([
      task(moved("Work", 1)),
      task(null),
      task(moved("Personal", 2)),
      task(moved("Personal", 3)),
    ]);
    expect(boards).toEqual([
      { name: "Personal", tasks: 2 },
      { name: "Work", tasks: 1 },
    ]);
    expect(movedAwayWarning(boards)).toBe(
      "3 tasks in this backup have moved with their project to another board since: Personal (2), Work (1). Replacing the board brings back a second copy of them here, beside the one on that board.",
    );
    expect(movedAwayWarning([{ name: "Personal", tasks: 1 }])).toMatch(/^1 task in this backup has moved/);
  });
});
