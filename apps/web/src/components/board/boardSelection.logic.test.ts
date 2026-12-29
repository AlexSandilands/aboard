import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  cardClickOpens,
  isPlannable,
  isPickClick,
  isWindowPress,
  pickedAmong,
  pickedShare,
  pickMode,
  pickRange,
  plannableTasks,
  setPicked,
  togglePicked,
} from "./boardSelection.logic";

const task = (over: Partial<TaskSummary>): TaskSummary =>
  ({
    id: `t-${over.number ?? 1}`,
    number: 1,
    projectId: "p-1",
    kind: "task",
    status: "backlog",
    archivedAt: null,
    progress: { done: 0, total: 0 },
    ...over,
  }) as TaskSummary;

describe("picking cards to plan", () => {
  it("toggles on Ctrl or ⌘, picks a range on Shift and adds one on both", () => {
    const keys = { ctrlKey: false, metaKey: false, shiftKey: false };
    expect(pickMode({ ...keys, ctrlKey: true })).toBe("toggle");
    expect(pickMode({ ...keys, metaKey: true })).toBe("toggle");
    expect(pickMode({ ...keys, shiftKey: true })).toBe("range");
    expect(pickMode({ ...keys, shiftKey: true, ctrlKey: true })).toBe("add-range");
    expect(pickMode({ ...keys, shiftKey: true, metaKey: true })).toBe("add-range");
    expect(isPickClick({ ...keys, shiftKey: true })).toBe(true);
    expect(isPickClick(keys)).toBe(false);
  });

  it("plans Backlog and plan-less open tasks, never epics, archived or done ones", () => {
    expect(isPlannable(task({}))).toBe(true);
    expect(isPlannable(task({ manual: true }))).toBe(false);
    expect(isPlannable(task({ status: "backlog", progress: { done: 0, total: 3 } }))).toBe(true);
    expect(isPlannable(task({ status: "in_progress", progress: { done: 0, total: 0 } }))).toBe(true);
    expect(isPlannable(task({ status: "planned", progress: { done: 0, total: 3 } }))).toBe(false);
    expect(isPlannable(task({ kind: "epic" }))).toBe(false);
    expect(isPlannable(task({ archivedAt: "2026-01-01" }))).toBe(false);
    expect(isPlannable(task({ status: "done" }))).toBe(false);
  });

  it("lists the project's plannable tasks in number order and keeps the pick among them", () => {
    const tasks = [
      task({ number: 5 }),
      task({ number: 2 }),
      task({ number: 3, projectId: "p-2" }),
      task({ number: 4, kind: "epic" }),
    ];
    const plannable = plannableTasks(tasks, "p-1");
    expect(plannable.map((t) => t.number)).toEqual([2, 5]);
    expect(pickedAmong(["t-5", "t-3", "t-2"], plannable)).toEqual(["t-2", "t-5"]);
  });

  it("keeps every picked card in the pick, but the planning picker ticks only the plannable ones", () => {
    const tasks = [task({ number: 2 }), task({ number: 3, status: "done" }), task({ number: 4, kind: "epic" })];
    const picked = togglePicked(togglePicked(togglePicked([], "t-2"), "t-3"), "t-4");
    expect(picked).toEqual(["t-2", "t-3", "t-4"]);
    expect(pickedAmong(picked, plannableTasks(tasks, "p-1"))).toEqual(["t-2"]);
  });
});

describe("picking a range", () => {
  const shown = ["a", "b", "c", "d", "e"];
  const none = { picked: [], anchor: null };

  it("picks from the last picked card to this one, whichever is higher", () => {
    expect(pickRange({ picked: ["b"], anchor: "b" }, shown, "d")).toEqual({ picked: ["b", "c", "d"], anchor: "b" });
    expect(pickRange({ picked: ["d"], anchor: "d" }, shown, "b")).toEqual({ picked: ["b", "c", "d"], anchor: "d" });
  });

  it("counts again from the same card, so a range shrinks and turns around", () => {
    const wide = pickRange({ picked: ["c"], anchor: "c" }, shown, "e");
    const narrow = pickRange(wide, shown, "d");
    expect(narrow).toEqual({ picked: ["c", "d"], anchor: "c" });
    expect(pickRange(narrow, shown, "a")).toEqual({ picked: ["a", "b", "c"], anchor: "c" });
  });

  it("replaces the pick, unless it adds to it", () => {
    const before = { picked: ["a", "d"], anchor: "d" };
    expect(pickRange(before, shown, "e").picked).toEqual(["d", "e"]);
    expect(pickRange(before, shown, "e", { add: true })).toEqual({ picked: ["a", "d", "e"], anchor: "d" });
  });

  it("starts at the open task only while nothing is picked", () => {
    expect(pickRange(none, shown, "c", { from: "a" })).toEqual({ picked: ["a", "b", "c"], anchor: "a" });
    expect(pickRange({ picked: ["d"], anchor: "d" }, shown, "e", { from: "a" }).picked).toEqual(["d", "e"]);
    expect(pickRange(none, shown, "c")).toEqual({ picked: ["c"], anchor: "c" });
  });

  it("picks just the card when the start isn't among the ones shown", () => {
    expect(pickRange({ picked: ["x"], anchor: "x" }, shown, "c")).toEqual({ picked: ["c"], anchor: "c" });
    expect(pickRange({ picked: ["x"], anchor: "x" }, shown, "c", { add: true })).toEqual({
      picked: ["x", "c"],
      anchor: "c",
    });
  });
});

describe("a section's box", () => {
  it("says how many of its tasks are picked", () => {
    expect(pickedShare(["x"], ["a", "b"])).toBe("none");
    expect(pickedShare(["x", "a"], ["a", "b"])).toBe("some");
    expect(pickedShare(["b", "x", "a"], ["a", "b"])).toBe("all");
  });

  it("adds or takes out all of them and leaves the rest of the pick", () => {
    expect(setPicked(["x", "a"], ["a", "b"], true)).toEqual(["x", "a", "b"]);
    expect(setPicked(["x", "a"], ["a", "b"], false)).toEqual(["x"]);
  });
});

describe("opening a card", () => {
  const click = (detail: number, altKey = false) => ({ detail, altKey });

  it("opens the panel on a single click or Enter, with no delay to wait for a second", () => {
    expect(cardClickOpens(click(1))).toBe("open");
    expect(cardClickOpens(click(0))).toBe("open");
    expect(cardClickOpens()).toBe("open");
  });

  it("expands on the second click of a double-click", () => {
    expect(cardClickOpens(click(2))).toBe("expand");
    expect(cardClickOpens(click(3))).toBe("none");
  });

  it("opens the window in one step on Alt+click", () => {
    expect(cardClickOpens(click(1, true))).toBe("window");
    expect(cardClickOpens(click(0, true))).toBe("window");
    expect(cardClickOpens(click(2, true))).toBe("none");
  });

  it("keeps text selection and drags away from double and Alt presses only", () => {
    expect(isWindowPress(click(1))).toBe(false);
    expect(isWindowPress(click(2))).toBe(true);
    expect(isWindowPress(click(1, true))).toBe(true);
  });
});
