import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  cardClickOpens,
  isPlannable,
  isPickClick,
  isTap,
  isWindowPress,
  pickedAmong,
  pickedShare,
  pickMode,
  pickRange,
  plannableTasks,
  returnPicked,
  sameProject,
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
    const picked = ["t-2", "t-3", "t-4"].reduce(togglePicked, { picked: [], anchor: null }).picked;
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

describe("where a range counts from after taking some out", () => {
  const shown = ["a", "b", "c", "d", "e", "f"];

  it("is the last one still picked, not the one taken out", () => {
    const pick = ["a", "d", "d"].reduce(togglePicked, { picked: [], anchor: null });
    expect(pick).toEqual({ picked: ["a"], anchor: "a" });
    expect(pickRange(pick, shown, "c").picked).toEqual(["a", "b", "c"]);
  });

  it("stays when another one is taken out", () => {
    expect(togglePicked({ picked: ["a", "d"], anchor: "d" }, "a")).toEqual({ picked: ["d"], anchor: "d" });
  });

  it("is the last one still picked after a section with it is taken out", () => {
    const pick = setPicked({ picked: ["a", "d", "e"], anchor: "d" }, ["d", "e"], false);
    expect(pick).toEqual({ picked: ["a"], anchor: "a" });
    expect(pickRange(pick, shown, "b").picked).toEqual(["a", "b"]);
  });

  it("is none once nothing is picked", () => {
    expect(togglePicked({ picked: ["a"], anchor: "a" }, "a")).toEqual({ picked: [], anchor: null });
    expect(setPicked({ picked: ["a", "b"], anchor: "a" }, ["a", "b"], false)).toEqual({ picked: [], anchor: null });
  });
});

describe("tasks a refused change puts back", () => {
  it("join what was picked since, which a range still counts from", () => {
    expect(returnPicked({ picked: ["x", "y"], anchor: "y" }, ["b"])).toEqual({ picked: ["x", "y", "b"], anchor: "y" });
  });

  it("are the pick when there is no other", () => {
    expect(returnPicked({ picked: [], anchor: null }, ["b", "c"])).toEqual({ picked: ["b", "c"], anchor: "b" });
  });
});

describe("a range in the priority lane, which mixes projects", () => {
  const cards = [
    { id: "a1", projectId: "a" },
    { id: "b1", projectId: "b" },
    { id: "a2", projectId: "a" },
    { id: "b2", projectId: "b" },
  ];
  const upTo = (id: string) => sameProject(cards, id).map((c) => c.id);
  const none = { picked: [], anchor: null };

  it("leaves out another project's cards in between", () => {
    expect(pickRange({ picked: ["a1"], anchor: "a1" }, upTo("a2"), "a2").picked).toEqual(["a1", "a2"]);
  });

  it("doesn't start at another project's card, picked or open", () => {
    expect(pickRange({ picked: ["a1"], anchor: "a1" }, upTo("b2"), "b2").picked).toEqual(["b2"]);
    expect(pickRange(none, upTo("b2"), "b2", { from: "a1" }).picked).toEqual(["b2"]);
    expect(pickRange(none, upTo("b2"), "b2", { from: "b1" }).picked).toEqual(["b1", "b2"]);
  });
});

describe("a tap", () => {
  it("is a finger's click, not a mouse's or a key's, whatever the device", () => {
    for (const coarse of [true, false]) {
      expect(isTap({ pointerType: "touch", detail: 1 }, coarse)).toBe(true);
      expect(isTap({ pointerType: "mouse", detail: 1 }, coarse)).toBe(false);
      expect(isTap({ pointerType: "", detail: 0 }, coarse)).toBe(false);
    }
  });

  it("goes by the device where the browser doesn't say", () => {
    expect(isTap({ detail: 1 }, true)).toBe(true);
    expect(isTap({ detail: 1 }, false)).toBe(false);
    expect(isTap({ detail: 0 }, true)).toBe(false);
  });
});

describe("a section's box", () => {
  it("says how many of its tasks are picked", () => {
    expect(pickedShare(["x"], ["a", "b"])).toBe("none");
    expect(pickedShare(["x", "a"], ["a", "b"])).toBe("some");
    expect(pickedShare(["b", "x", "a"], ["a", "b"])).toBe("all");
  });

  it("adds or takes out all of them and leaves the rest of the pick", () => {
    const pick = { picked: ["x", "a"], anchor: "x" };
    expect(setPicked(pick, ["a", "b"], true)).toEqual({ picked: ["x", "a", "b"], anchor: "a" });
    expect(setPicked(pick, ["a", "b"], false)).toEqual({ picked: ["x"], anchor: "x" });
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
