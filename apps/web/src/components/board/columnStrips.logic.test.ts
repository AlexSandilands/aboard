import type { TaskStatus, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { PRIORITY_PROJECT, STATUS_ORDER, type Lane } from "./board.logic";
import {
  bandPlace,
  canFold,
  columnOf,
  columnsMinWidth,
  columnTemplate,
  keepsColumnInView,
  rowShift,
  scrolledAway,
  STRIPS_MIN_BOARD_WIDTH,
  stripAttention,
  stripColumns,
  stripCount,
  stripLabel,
  withColumnFolded,
  withColumnOpened,
  withOpenTask,
  withStripCount,
  type StripState,
} from "./columnStrips.logic";

/** The board's own padding and gap at the usual font size. */
const space = (width: number) => ({ width, padding: 40, gap: 12 });
const closed: StripState = { count: 0, opened: [], taskColumn: null };
const at = (count: number, ...opened: TaskStatus[]): StripState => ({ count, opened, taskColumn: null });

describe("stripCount", () => {
  it("shrinks nothing while the five columns fit", () => {
    expect(columnsMinWidth(0, space(0))).toBe(1288);
    expect(stripCount(space(1288))).toBe(0);
    expect(stripCount(space(1920))).toBe(0);
  });

  it("shrinks only as many as the rest need", () => {
    expect(stripCount(space(1287))).toBe(1);
    expect(stripCount(space(1096))).toBe(1);
    expect(stripCount(space(1095))).toBe(2);
    expect(stripCount(space(904))).toBe(2);
    expect(stripCount(space(903))).toBe(3);
  });

  it.each([
    // window, sidebar, panel, strips
    [1280, 0, 0, 1],
    [1280, 256, 0, 2],
    [1280, 0, 540, 3],
    [1280, 256, 540, 3],
    [1366, 0, 540, 3],
    [1440, 256, 0, 1],
    [1440, 0, 540, 3],
    [1920, 0, 540, 0],
    [1920, 256, 540, 1],
    [1920, 256, 1344, 0],
  ])("a %i px window with a %i px sidebar and a %i px panel has %i strips", (window, sidebar, panel, strips) => {
    expect(stripCount(space(window - sidebar - panel))).toBe(strips);
  });

  it("keeps every column in view from 712 px up, and never adds a strip as the board widens", () => {
    let previous = 3;
    for (let width = 700; width <= 2000; width += 1) {
      const count = stripCount(space(width));
      expect(count).toBeLessThanOrEqual(previous);
      previous = count;
    }
    for (let width = 712; width <= 2000; width += 1) {
      expect(columnsMinWidth(stripCount(space(width)), space(width))).toBeLessThanOrEqual(width);
    }
  });

  it("leaves a phone to scroll sideways", () => {
    expect(stripCount(space(390))).toBe(0);
    expect(stripCount(space(STRIPS_MIN_BOARD_WIDTH - 1))).toBe(0);
    expect(stripCount(space(STRIPS_MIN_BOARD_WIDTH))).toBe(3);
    // Not laid out yet.
    expect(stripCount(space(0))).toBe(0);
  });
});

describe("stripColumns", () => {
  it("shrinks Done, then Backlog, then Planned, in board order", () => {
    expect(stripColumns(at(0))).toEqual([]);
    expect(stripColumns(at(1))).toEqual(["done"]);
    expect(stripColumns(at(2))).toEqual(["backlog", "done"]);
    expect(stripColumns(at(3))).toEqual(["backlog", "planned", "done"]);
  });

  it("shrinks the next column when one is opened", () => {
    expect(stripColumns(at(1, "done"))).toEqual(["backlog"]);
    expect(stripColumns(at(2, "done"))).toEqual(["backlog", "planned"]);
    expect(stripColumns(at(2, "backlog"))).toEqual(["planned", "done"]);
  });

  it("puts the column opened before away when nothing else can shrink", () => {
    expect(stripColumns(at(2, "done", "backlog"))).toEqual(["planned", "done"]);
    expect(stripColumns(at(1, "done", "backlog"))).toEqual(["planned"]);
  });

  it("never shrinks the last one opened, even without room for it", () => {
    expect(stripColumns(at(3, "done"))).toEqual(["backlog", "planned"]);
    expect(stripColumns(at(3, "done", "planned"))).toEqual(["backlog", "done"]);
  });
});

it("columnTemplate gives strips a fixed width and shares the rest", () => {
  expect(columnTemplate(["done"])).toBe(
    "minmax(240px, 1fr) minmax(240px, 1fr) minmax(240px, 1fr) minmax(240px, 1fr) 48px",
  );
});

describe("strip state", () => {
  it("keeps the same state for the same count, so measuring again renders nothing", () => {
    const state = at(2, "done");
    expect(withStripCount(state, 2)).toBe(state);
  });

  it("forgets opened columns once there is room for all, but not while there isn't", () => {
    expect(withStripCount(at(3, "done"), 1).opened).toEqual(["done"]);
    expect(withStripCount(at(3, "done"), 0).opened).toEqual([]);
  });

  it("never opens In Progress or Review, which are never strips", () => {
    expect(withColumnOpened(at(2), "review")).toEqual(at(2));
    expect(withColumnOpened(at(2, "done", "backlog"), "done").opened).toEqual(["backlog", "done"]);
  });

  it("opens the column of the task that opens, before the panel takes the room", () => {
    const opened = withOpenTask(closed, "t1", "done");
    expect(stripColumns(withStripCount(opened, 3))).toEqual(["backlog", "planned"]);
    // The sidebar closing and opening again leaves room and takes it: the open task's card stays in view.
    expect(withStripCount(withStripCount(opened, 3), 0).opened).toEqual(["done"]);
  });

  it("leaves the order alone for a task in a column that never shrinks, and on none", () => {
    expect(withOpenTask(at(3, "done"), "t1", "in_progress")).toEqual(at(3, "done"));
    expect(withOpenTask(at(3, "done"), "t1", null)).toEqual(at(3, "done"));
  });

  it("goes back to the usual order when the panel closes", () => {
    expect(withOpenTask({ count: 2, opened: ["done", "planned"], taskColumn: "done" }, null, null)).toEqual(at(2));
  });

  it("drops columns opened with room for all, which were never strips", () => {
    expect(withOpenTask(withOpenTask(closed, "t1", "done"), "t2", "planned").opened).toEqual(["planned"]);
    expect(withOpenTask(withOpenTask(closed, "t1", "done"), "t2", "review").opened).toEqual([]);
  });

  it("folds an opened column back, and only offers it when it would become a strip", () => {
    expect(withColumnFolded({ count: 1, opened: ["done"], taskColumn: "done" }, "done")).toEqual(at(1));
    expect(canFold(at(1, "done"), "done")).toBe(true);
    // One strip is enough, and that is Done.
    expect(canFold(at(1, "backlog"), "backlog")).toBe(false);
    expect(canFold(at(1), "backlog")).toBe(false);
  });
});

describe("rowShift", () => {
  it("scrolls by as much as the row moved", () => {
    const was = { top: 500, height: 200 };
    expect(rowShift(was, { top: 300, height: 200 }, { edge: 90 })).toBe(-200);
    expect(rowShift(was, { top: 650, height: 200 }, { edge: 90 })).toBe(150);
    // A short row right under the headers isn't pushed down to show more than there is of it.
    expect(rowShift({ top: 95, height: 200 }, { top: 300, height: 56 }, { edge: 90 })).toBe(205);
  });
  it("keeps a row that still reaches the screen where it was, however far down it the board is scrolled", () => {
    expect(rowShift({ top: -600, height: 2500 }, { top: -900, height: 2000 }, { edge: 90 })).toBe(-300);
  });
  it("leaves a row alone that kept its height, however little of its end is in sight", () => {
    const was = { top: -2864, height: 2992 };
    expect(rowShift(was, was, { edge: 90 })).toBe(0);
    expect(rowShift(was, { ...was, top: -2700 }, { edge: 90 })).toBe(164);
    expect(rowShift({ top: 500, height: 200 }, { top: 500, height: 200 }, { pointerY: 695 })).toBe(0);
  });
  it("keeps the end of a row in sight that became shorter than what was scrolled past", () => {
    const was = { top: -611, height: 2252 };
    const now = { top: -611, height: 400 };
    const top = now.top - rowShift(was, now, { edge: 90 });
    expect(top).toBeLessThan(90);
    expect(top + now.height).toBe(210);
    // Shorter than that: all of it, right under the headers.
    expect(-611 - rowShift(was, { top: -611, height: 56 }, { edge: 90 })).toBe(90);
  });
  it("keeps the row under a pointer holding a card, even when it got shorter than the pointer was into it", () => {
    const was = { top: 500, height: 900 };
    expect(rowShift(was, { top: 300, height: 200 }, { pointerY: 600 })).toBe(-200);
    // 700 px into a row that is now 200 tall: the row has to come down to the pointer.
    const now = { top: 500, height: 200 };
    const top = now.top - rowShift(was, now, { pointerY: 1200 });
    expect(top + now.height).toBeGreaterThan(1200);
    expect(top).toBeLessThan(1200);
  });
});

describe("bandPlace", () => {
  const strips: TaskStatus[] = ["backlog", "planned", "done"];
  it("leaves a band that covers a full column", () => {
    expect(bandPlace({ start: 0, end: 2 }, strips)).toEqual({ start: 0, end: 2 });
    expect(bandPlace({ start: 0, end: 0 }, [])).toEqual({ start: 0, end: 0 });
  });
  it("reaches the nearest full column when all its tasks are in strips", () => {
    expect(bandPlace({ start: 0, end: 0 }, strips)).toEqual({ start: 0, end: 2 });
    expect(bandPlace({ start: 0, end: 0 }, ["backlog", "done"])).toEqual({ start: 0, end: 1 });
    expect(bandPlace({ start: 1, end: 1 }, strips)).toEqual({ start: 1, end: 2 });
    expect(bandPlace({ start: 4, end: 4 }, strips)).toEqual({ start: 3, end: 4 });
  });
});

const task = (id: string, attention: TaskSummary["attention"] = []) => ({ id, attention }) as unknown as TaskSummary;
const cells = (filled: Partial<Record<TaskStatus, TaskSummary[]>>) =>
  Object.fromEntries(STATUS_ORDER.map((status) => [status, filled[status] ?? []])) as Record<TaskStatus, TaskSummary[]>;

it("columnOf finds a card in a band, among the loose cards and inside a finished epic", () => {
  const lane: Lane = {
    project: PRIORITY_PROJECT,
    bands: [{ id: "epic", epic: task("epic"), cells: cells({ planned: [task("a")] }), start: 1, end: 1 }],
    cells: cells({ backlog: [task("b")], done: [task("finished")] }),
    epicChildren: { finished: [task("c")] },
  };
  expect(columnOf([lane], "a")).toBe("planned");
  expect(columnOf([lane], "b")).toBe("backlog");
  expect(columnOf([lane], "c")).toBe("done");
  expect(columnOf([lane], "epic")).toBeNull();
  expect(columnOf([lane], "gone")).toBeNull();
});

it("names a strip by its column, count and whether something in it needs the user", () => {
  const warning = { kind: "blocked_step", severity: "warning" } as TaskSummary["attention"][number];
  const error = { kind: "pr_checks_failing", severity: "error" } as TaskSummary["attention"][number];
  expect(stripAttention([task("a")])).toBeNull();
  expect(stripAttention([task("a", [warning])])).toBe("warning");
  expect(stripAttention([task("a", [warning]), task("b", [error])])).toBe("error");
  expect(stripLabel("Done", 66, null)).toBe("Done, 66 tasks");
  expect(stripLabel("Planned", 1, "error")).toBe("Planned, 1 task, needs attention");
});

describe("keepsColumnInView", () => {
  it("always keeps a clicked card's column in view", () => {
    expect(keepsColumnInView("a", { clicked: "a", scrollToTask: true })).toBe(true);
    expect(keepsColumnInView("a", { clicked: "a", scrollToTask: false })).toBe(true);
  });

  it("leaves the board alone for a task opened elsewhere when opening one may not scroll it", () => {
    expect(keepsColumnInView("a", { clicked: null, scrollToTask: true })).toBe(true);
    expect(keepsColumnInView("a", { clicked: null, scrollToTask: false })).toBe(false);
    expect(keepsColumnInView("a", { clicked: "b", scrollToTask: false })).toBe(false);
  });

  it("has nothing to keep once the task is closed", () => {
    expect(keepsColumnInView(null, { clicked: null, scrollToTask: true })).toBe(false);
  });
});

describe("scrolledAway", () => {
  it("is a scroll by something else, not the browser's rounding or a shorter box", () => {
    expect(scrolledAway(200, 200, 900)).toBe(false);
    expect(scrolledAway(199.5, 200, 900)).toBe(false);
    expect(scrolledAway(150, 200, 150)).toBe(false);
    expect(scrolledAway(150, 200, 900)).toBe(true);
    // Scrolled on to the end by hand.
    expect(scrolledAway(900, 200, 900)).toBe(true);
  });
});
