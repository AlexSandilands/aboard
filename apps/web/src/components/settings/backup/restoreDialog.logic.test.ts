import type { BackupDiffTask, MovedAway } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { chosenCommit, NOTHING_CHOSEN, pickedNow, pickTask } from "./restoreDialog.logic";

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

describe("what to restore", () => {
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
});
