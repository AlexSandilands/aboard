import type { BackedUpBoard, BackupDiffTask, MovedAway } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardChoices,
  firstChoice,
  movedAwayBoards,
  movedAwayNote,
  movedAwayWarning,
  taskHeldBack,
  timeChoices,
  wholeBoardLine,
} from "./restoreDialog.logic";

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

const saved = (folder: string, over: Partial<BackedUpBoard> = {}): BackedUpBoard => ({
  folder,
  name: folder,
  color: 200,
  tasks: 3,
  savedAt: "2026-12-21T17:05:00",
  savedBy: "laptop",
  boardId: null,
  archived: false,
  broughtBackAs: null,
  ...over,
});

describe("what to restore", () => {
  it("offers the boards that are here first, and says where the others are", () => {
    const boards = [
      saved("Gone"),
      saved("Brought", { broughtBackAs: "b3" }),
      saved("Old", { boardId: "b2", archived: true }),
      saved("Main", { boardId: "b1" }),
    ];
    expect(boardChoices(boards).map(({ label }) => label)).toEqual([
      "Old (archived)",
      "Main",
      "Gone (not here now)",
      "Brought (its earlier backups)",
    ]);
    expect(firstChoice(boards, "b1")).toBe("Main");
    expect(firstChoice(boards, "elsewhere")).toBe("Old");
    expect(firstChoice([], "b1")).toBe("");
  });

  it("tells backups apart by their time, to the second where two are of one minute", () => {
    const commit = (committedAt: string) => ({ commit: committedAt, shortCommit: "", committedAt, subject: "" });
    const commits = ["2026-12-24T14:05:40", "2026-12-24T14:05:10", "2026-12-23T18:05:00", "2025-12-21T17:05:00"];
    const labels = timeChoices(commits.map(commit), new Date("2026-12-24T15:00:00"), "en-GB");
    expect(labels.map(({ label }) => label)).toEqual([
      "Today, 14:05:40",
      "Today, 14:05:10",
      "Yesterday, 18:05",
      "21 December 2025, 17:05",
    ]);
  });

  it("says what the whole board does to what is here", () => {
    expect(wholeBoardLine("Home", { here: true, others: true })).toContain("your other boards don't change");
    // The only board brings what the boards share with it.
    expect(wholeBoardLine("Home", { here: true, others: false })).toContain("Cortex's settings and automations");
    expect(wholeBoardLine("Home", { here: false, others: true })).toContain("added as a board of its own");
  });

  it("holds back a task that has no project to go to", () => {
    expect(taskHeldBack({ ...task(null), projectOnBoard: true })).toBeNull();
    expect(taskHeldBack(task(null))).toBe("Its project App isn't on the board.");
    expect(taskHeldBack(task(moved("Personal")))).toContain("Personal");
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
      "3 tasks in this backup have moved with their project to another board since: Personal (2), Work (1). Restoring the board brings back a second copy of them here, beside the one on that board.",
    );
    expect(movedAwayWarning([{ name: "Personal", tasks: 1 }])).toMatch(/^1 task in this backup has moved/);
  });
});
