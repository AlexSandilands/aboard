import type { BackedUpBoard, BackupDiffTask, MovedAway } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardChoices,
  canRestore,
  chosenCommit,
  firstChoice,
  movedAwayBoards,
  movedAwayNote,
  movedAwayWarning,
  NOTHING_CHOSEN,
  pickedNow,
  pickTask,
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
    expect(wholeBoardLine("Home", { here: true, others: true, replacesStarter: false })).toContain(
      "your other boards don't change",
    );
    // The only board brings what the boards share with it.
    expect(wholeBoardLine("Home", { here: true, others: false, replacesStarter: false })).toContain(
      "Cortex's settings and automations",
    );
    const added = { here: false, others: true, replacesStarter: false };
    expect(wholeBoardLine("Home", added)).toMatch(/added as a board of its own.*The boards you have don't change/);
    // On a new Cortex the empty board goes, and what was set there with it.
    const replacing = wholeBoardLine("Home", { ...added, others: false, replacesStarter: true });
    expect(replacing).toContain("Cortex's settings and automations are replaced");
    expect(replacing).not.toContain("don't change");
  });

  it("starts on the latest backup, and stays on one that was picked as new ones come", () => {
    const commits = (...shas: string[]) =>
      shas.map((commit) => ({ commit, shortCommit: commit, committedAt: "2026-12-24T14:05:40", subject: "" }));
    expect(chosenCommit("", [])).toBe("");
    expect(chosenCommit("", commits("b", "a"))).toBe("b");
    expect(chosenCommit("", commits("c", "b", "a"))).toBe("c");
    expect(chosenCommit("a", commits("c", "b", "a"))).toBe("a");
  });

  it("restores a ticked task from the backup it was ticked in, though a newer one came since", () => {
    const history = (...shas: string[]) =>
      shas.map((commit) => ({ commit, shortCommit: commit, committedAt: "2026-12-24T14:05:40", subject: "" }));
    // On the latest there is, which nobody chose.
    const shown = { folder: "home", commit: chosenCommit(NOTHING_CHOSEN.commit, history("b", "a")) };
    const one = pickTask(NOTHING_CHOSEN, 12, shown);
    expect(one).toEqual({ folder: "home", commit: "b", picked: new Set([12]) });
    expect(chosenCommit(one.commit, history("c", "b", "a"))).toBe("b");
    const two = pickTask(one, 13, { folder: "home", commit: "b" });
    expect([...two.picked]).toEqual([12, 13]);
    expect([...pickTask(two, 12, { folder: "home", commit: "b" }).picked]).toEqual([13]);
    expect(NOTHING_CHOSEN.picked.size).toBe(0);
  });

  it("restores only the ticked tasks that the list still offers", () => {
    const listed = (number: number, over: Partial<BackupDiffTask> = {}): BackupDiffTask => ({
      ...task(null),
      number,
      taskId: `t${number}`,
      projectOnBoard: true,
      ...over,
    });
    // #13 is on the board as it was by now, #14 has moved away, and #15 was never ticked.
    const tasks = [listed(12), listed(14, { movedAway: moved("Personal") }), listed(15)];
    expect(pickedNow(new Set([12, 13, 14]), tasks)).toEqual([12]);
    expect(pickedNow(new Set([12]), [])).toEqual([]);
  });

  it("replaces a whole board only once the backup was compared with it", () => {
    expect(canRestore("board", { here: true, compared: false, picked: 0 })).toBe(false);
    expect(canRestore("board", { here: true, compared: true, picked: 0 })).toBe(true);
    // There is nothing to compare one with that isn't here.
    expect(canRestore("board", { here: false, compared: false, picked: 0 })).toBe(true);
    expect(canRestore("tasks", { here: true, compared: true, picked: 0 })).toBe(false);
    expect(canRestore("tasks", { here: true, compared: true, picked: 1 })).toBe(true);
    expect(canRestore("tasks", { here: true, compared: false, picked: 1 })).toBe(false);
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
    expect(movedAwayNote({ ...moved("Personal"), alone: true })).toMatch(/^Moved to Personal as #57, /);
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
      "3 tasks in this backup have moved to another board since: Personal (2), Work (1). Restoring the board brings back a second copy of them here, beside the one on that board.",
    );
    expect(movedAwayWarning([{ name: "Personal", tasks: 1 }])).toMatch(/^1 task in this backup has moved/);
  });
});
