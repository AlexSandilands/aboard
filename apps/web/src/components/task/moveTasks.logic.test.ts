import {
  type BoardList,
  type ListedBoard,
  type TaskMovePreview,
  type TaskMoveResult,
  movedNumbers,
  taskMoveNotes,
  taskMovesLine,
  tasksMovedLine,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  allPlaced,
  canMoveTasks,
  movesToBoard,
  movingName,
  placed,
  skippedLine,
  targetHint,
  tooManyLine,
} from "./moveTasks.logic";

const board = (id: string, more: Partial<ListedBoard> = {}) =>
  ({ id, name: id, color: 200, state: "open", error: null, path: `/b/${id}/`, ...more }) as ListedBoard;
const list = (boards: ListedBoard[], canManage = true): BoardList => ({
  current: "main",
  boards,
  canManage,
});

const shop = { id: "p1", title: "shop", tasks: 2 };
const there = { id: "q1", title: "Shop" };
const preview = (more: Partial<TaskMovePreview> = {}): TaskMovePreview => ({
  from: { id: "main", name: "Main" },
  to: { id: "personal", name: "Personal" },
  tasks: ["#12 Fix login", "#13 Add logo"],
  refusals: [],
  projects: [{ ...shop, into: there, match: { ...there, why: "repository" } }],
  targets: [there, { id: "q2", title: "General" }],
  assigned: "a",
  images: 0,
  missingImages: 0,
  lostLinks: [],
  sailOff: [],
  sailFlagsOff: [],
  branchesCleared: [],
  machinesCleared: [],
  renumbered: [],
  takenBack: [],
  ...more,
});

describe("who is offered the move", () => {
  it("needs another open board, and leave to manage them", () => {
    expect(canMoveTasks(list([board("main"), board("personal")]))).toBe(true);
    expect(canMoveTasks(list([board("main"), board("personal")], false))).toBe(false);
    expect(canMoveTasks(list([board("main")]))).toBe(false);
    expect(canMoveTasks(list([board("main"), board("old", { state: "archived" })]))).toBe(false);
    expect(canMoveTasks(list([board("main"), board("broken", { error: "can't open" })]))).toBe(false);
    expect(canMoveTasks(undefined)).toBe(false);
  });

  it("leaves out epics and archived tasks", () => {
    expect(movesToBoard({ kind: "task", archivedAt: null })).toBe(true);
    expect(movesToBoard({ kind: "epic", archivedAt: null })).toBe(false);
    expect(movesToBoard({ kind: "task", archivedAt: "2026-12-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("the dialog", () => {
  it("names one task by its number and several by how many", () => {
    const task = { id: "t1", number: 7, numberPrefix: "E", title: "Fix login" };
    expect(movingName([task])).toBe("#E7");
    expect(movingName([task, { ...task, id: "t2" }])).toBe("2 tasks");
    expect(skippedLine(0)).toBeNull();
    expect(skippedLine(1)).toBe("1 epic or archived task of your pick stays here.");
    expect(skippedLine(2)).toBe("2 epics and archived tasks of your pick stay here.");
    expect(tooManyLine(500)).toBeNull();
    expect(tooManyLine(501)).toContain("500");
  });

  it("says why a project was chosen, and asks for one where there is no match", () => {
    const [project] = preview().projects;
    expect(targetHint(project!)).toBe("It has the same repository.");
    expect(targetHint({ ...project!, match: { ...there, why: "general" } })).toBe("General goes to General.");
    expect(targetHint({ ...project!, into: { id: "q2", title: "General" } })).toBe("Chosen by you.");
    expect(targetHint({ ...project!, into: null, match: null })).toBe(
      "No project there is the same as shop. Choose one for them.",
    );
  });

  it("shows a choice before the server has answered it, and moves only once every project has one", () => {
    const open = preview({
      projects: [
        { ...shop, into: null, match: null },
        { id: "p2", title: "blog", tasks: 1, into: there, match: { ...there, why: "id" } },
      ],
    });
    expect(allPlaced(open)).toBe(false);
    expect(placed(open, {}).map((p) => p.into?.id)).toEqual([undefined, "q1"]);
    expect(placed(open, { p1: "q2" }).map((p) => p.into?.id)).toEqual(["q2", "q1"]);
    // One that has gone since isn't a choice any more.
    expect(placed(open, { p1: "gone" }).map((p) => p.into?.id)).toEqual([undefined, "q1"]);
    expect(allPlaced({ projects: placed(open, { p1: "q2" }) })).toBe(true);
  });

  it("says nothing else when nothing is lost", () => {
    expect(taskMovesLine(preview())).toBe("2 tasks");
    expect(taskMovesLine(preview({ images: 1 }))).toBe("2 tasks and 1 image");
    expect(taskMoveNotes(preview())).toEqual([]);
  });

  it("lists what changes, epics apart from the other links", () => {
    const link = { task: "#12 Fix login", other: "#4 Checkout", otherProject: "shop" };
    const notes = taskMoveNotes(
      preview({
        renumbered: [{ taskId: "t1", title: "Fix login", from: "#12", to: "#57", back: false }],
        lostLinks: [
          { ...link, kind: "epic" },
          { ...link, kind: "blocked-by" },
          { ...link, kind: "closes" },
        ],
        sailOff: ["#12 Fix login"],
        sailFlagsOff: ["#20 Ship it"],
        branchesCleared: [{ task: "#12 Fix login", branch: "release/2" }],
        machinesCleared: ["#12 Fix login", "#13 Add logo"],
        takenBack: ["#13 Add logo"],
        missingImages: 1,
      }),
    );
    expect(notes.map((note) => note.title)).toEqual([
      "1 of them gets a new number: “Personal” has used its number already.",
      "1 task leaves its epic, which stays here.",
      "2 links to tasks that stay are dropped.",
      "1 task loses its Sail flag.",
      "1 task that stays loses its Sail flag, with a blocker that isn't done.",
      "1 task loses its target branch, as the project there isn't of the same repository.",
      "2 tasks can't run on their machine there, and follow their project's choice.",
      "1 task that machines hold is taken back first.",
      "1 image has no file here, and moves without one.",
    ]);
    expect(notes[0]!.rows).toEqual([{ number: "#12 → #57", title: "Fix login" }]);
    expect(notes[5]!.rows).toEqual([{ number: "#12", title: "Fix login", detail: "release/2" }]);
    expect(notes[2]!.rows[0]).toEqual({
      number: "#12",
      title: "Fix login is blocked by #4 Checkout",
      detail: "shop",
    });
  });
});

describe("the numbers they get", () => {
  const task = (from: string, to: string, back = false) => ({ taskId: from, title: "Fix login", from, to, back });
  const titles = (tasks: string[], renumbered: TaskMovePreview["renumbered"]) =>
    taskMoveNotes(preview({ tasks, renumbered })).map((note) => note.title);

  it("says how many change, and which come back to the one they had", () => {
    const [one, two] = [task("#12", "#57"), task("#13", "#58")];
    expect(titles(["a"], [one])).toEqual(["It gets a new number: “Personal” has used its number already."]);
    expect(titles(["a", "b"], [one, two])).toEqual(["Both get new numbers: “Personal” has used theirs already."]);
    expect(titles(["a", "b", "c"], [one, two])).toEqual([
      "2 of them get new numbers: “Personal” has used theirs already.",
    ]);
    expect(titles(["a"], [task("#57", "#12", true)])).toEqual(["It gets back the number it had on “Personal”."]);
    expect(titles(["a", "b", "c"], [one, task("#57", "#4", true), task("#58", "#5", true)])).toEqual([
      "1 of them gets a new number: “Personal” has used its number already.",
      "2 of them get back the numbers they had on “Personal”.",
    ]);
  });
});

describe("the result", () => {
  const result = (tasks: Array<[string, string]>, missing = 0): TaskMoveResult => ({
    moveId: "m1",
    board: { id: "personal", name: "Personal", path: "/b/personal/" },
    tasks: tasks.map(([from, to], i) => ({ taskId: `t${i}`, title: `Task ${i}`, from, to })),
    images: { copied: 0, missing },
  });

  it("says where one task is now", () => {
    expect(tasksMovedLine(result([["#12", "#57"]]))).toBe("#12 is #57 on “Personal” now.");
    expect(tasksMovedLine(result([["#12", "#12"]]))).toBe("#12 is on “Personal” now, with the same number.");
    expect(movedNumbers(result([["#12", "#57"]]))).toBeNull();
  });

  it("counts several, with the new numbers first", () => {
    const several = result(
      [
        ["#12", "#12"],
        ["#13", "#57"],
      ],
      2,
    );
    expect(tasksMovedLine(several)).toBe("Moved 2 tasks to “Personal”. 2 images had no file to copy.");
    expect(movedNumbers(several)).toEqual({
      title: "1 of them got a new number.",
      rows: [
        { number: "#13 → #57", title: "Task 1" },
        { number: "#12", title: "Task 0" },
      ],
    });
    const all = result([
      ["#12", "#56"],
      ["#13", "#57"],
    ]);
    expect(movedNumbers(all)?.title).toBe("Both got new numbers.");
  });
});
