import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { sailUpdate } from "~/components/task/automation.logic";
import {
  automationEligible,
  bulkArchive,
  bulkAutoReview,
  bulkChecks,
  bulkSail,
  bulkCloseable,
  bulkLabel,
  bulkLabelChoices,
  bulkMove,
  bulkPriority,
  bulkSummary,
  bulkToBoard,
  bulkWontDo,
  isBulkMenu,
  pickedTasks,
  planGateRefuses,
} from "./bulkMenu.logic";

const task = (over: Partial<TaskSummary> & { number: number }): TaskSummary =>
  ({
    id: `t-${over.number}`,
    projectId: "p-1",
    kind: "task",
    status: "backlog",
    archivedAt: null,
    resolution: null,
    priority: false,
    manual: false,
    sail: null,
    autoMerge: null,
    autoReview: null,
    labels: [],
    progress: { done: 0, total: 3 },
    ...over,
  }) as TaskSummary;

describe("which menu opens", () => {
  it("is the bulk one only for a picked card while two or more are picked", () => {
    expect(isBulkMenu(["a", "b"], "a")).toBe(true);
    expect(isBulkMenu(["a", "b"], "c")).toBe(false);
    expect(isBulkMenu(["a"], "a")).toBe(false);
    expect(isBulkMenu([], "a")).toBe(false);
  });

  it("resolves archived cards too when they are passed in", () => {
    const tasks = [task({ number: 5 }), task({ number: 3, archivedAt: "2026-01-01" })];
    expect(pickedTasks(["t-5", "t-3"], tasks).map((t) => t.number)).toEqual([3, 5]);
  });

  it("counts a task once when the board and a stale archived list both have it", () => {
    const live = task({ number: 3 });
    const stale = task({ number: 3, archivedAt: "2026-01-01" });
    expect(pickedTasks(["t-3"], [live, stale])).toEqual([live]);
  });

  it("resolves the pick to existing cards in number order, dropping deleted ones", () => {
    const tasks = [task({ number: 5 }), task({ number: 2 }), task({ number: 9 })];
    expect(pickedTasks(["t-5", "t-2", "t-gone"], tasks).map((t) => t.number)).toEqual([2, 5]);
  });
});

describe("bulk move", () => {
  it("skips cards already there, epics and archived cards", () => {
    const tasks = [
      task({ number: 1, status: "planned" }),
      task({ number: 2, status: "review" }),
      task({ number: 3, kind: "epic", status: "backlog" }),
      task({ number: 4, status: "planned", archivedAt: "2026-01-01" }),
    ];
    expect(bulkMove(tasks, "review").move.map((t) => t.number)).toEqual([1]);
  });

  it("refuses planless cards outside Backlog, but not manual ones", () => {
    const planless = task({ number: 1, status: "backlog", progress: { done: 0, total: 0 } });
    const manual = task({ number: 2, status: "backlog", progress: { done: 0, total: 0 }, manual: true });
    const planned = task({ number: 3, status: "backlog" });
    const result = bulkMove([planless, manual, planned], "in_progress");
    expect(result.refused.map((t) => t.number)).toEqual([1]);
    expect(result.move.map((t) => t.number)).toEqual([2, 3]);
    expect(planGateRefuses(planless, "backlog")).toBe(false);
  });
});

describe("bulk priority, close and archive", () => {
  const tasks = [
    task({ number: 1, priority: true }),
    task({ number: 2 }),
    task({ number: 3, kind: "epic" }),
    task({ number: 4, archivedAt: "2026-01-01", resolution: "wont_do" }),
  ];

  it("changes only open tasks whose priority differs", () => {
    expect(bulkPriority(tasks, true).map((t) => t.number)).toEqual([2]);
    expect(bulkPriority(tasks, false).map((t) => t.number)).toEqual([1]);
  });

  it("moves tasks to another board, and counts the epics and archived cards that stay", () => {
    expect(bulkToBoard(tasks).tasks.map((t) => t.number)).toEqual([1, 2]);
    expect(bulkToBoard(tasks).skipped).toBe(2);
    expect(bulkToBoard([tasks[2]!])).toEqual({ tasks: [], skipped: 1 });
  });

  it("closes tasks, never epics, and leaves Won't do ones alone", () => {
    expect(bulkWontDo(tasks).map((t) => t.number)).toEqual([1, 2]);
    expect(bulkCloseable(tasks).map((t) => t.number)).toEqual([1, 2, 4]);
  });

  it("archives the unarchived and unarchives the archived", () => {
    expect(bulkArchive(tasks, true).map((t) => t.number)).toEqual([1, 2, 3]);
    expect(bulkArchive(tasks, false).map((t) => t.number)).toEqual([4]);
  });
});

describe("bulk labels", () => {
  const full = Array.from({ length: 10 }, (_, i) => `l${i}`);
  const tasks = [
    task({ number: 1, labels: ["ui"] }),
    task({ number: 2, labels: ["ui", "bug"] }),
    task({ number: 3, labels: [] }),
    task({ number: 4, labels: full }),
  ];

  it("adds to cards without the label and with room for another", () => {
    expect(bulkLabel(tasks, "ui", "add").map((t) => t.number)).toEqual([3]);
    expect(bulkLabel(tasks, "new", "add").map((t) => t.number)).toEqual([1, 2, 3]);
  });

  it("removes from cards carrying it", () => {
    expect(bulkLabel(tasks, "ui", "remove").map((t) => t.number)).toEqual([1, 2]);
  });

  it("offers only labels that would change something", () => {
    const picked = tasks.slice(0, 3);
    expect(bulkLabelChoices(picked, ["bug", "ui", "x"], "add")).toEqual(["bug", "ui", "x"]);
    expect(bulkLabelChoices([picked[1]!], ["bug", "ui", "x"], "add")).toEqual(["x"]);
    expect(bulkLabelChoices(picked, ["bug", "ui", "x"], "remove")).toEqual(["bug", "ui"]);
  });
});

describe("wording", () => {
  it("summarises what was done, skipped and failed", () => {
    expect(bulkSummary((n) => `Moved ${n} to Review`, { ok: 3 })).toBe("Moved 3 tasks to Review");
    expect(bulkSummary((n) => `Moved ${n} to Review`, { ok: 2, skipped: 1, failed: 1 }, "no plan")).toBe(
      "Moved 2 tasks to Review, 1 skipped (no plan), 1 failed",
    );
    expect(bulkSummary((n) => `Turned Sail on for ${n}`, { ok: 4, unapproved: 1 })).toBe(
      "Turned Sail on for 4 tasks, 1 of them changed and still needs your yes",
    );
  });
});

describe("bulk automation", () => {
  const plain = task({ number: 1 });
  const epic = task({ number: 2, kind: "epic" });
  const manual = task({ number: 3, manual: true });
  const archived = task({ number: 4, archivedAt: "2026-01-01" });
  const all = [plain, epic, manual, archived];

  it("offers automation to open, non-manual tasks only", () => {
    expect(all.filter(automationEligible).map((t) => t.number)).toEqual([1]);
    expect(bulkSail(all, true).map((t) => t.number)).toEqual([1]);
    expect(bulkChecks(all).map((c) => [c.choice, c.change.map((t) => t.number), c.refused.length])).toEqual([
      ["never", [1], 0],
      ["before_merge", [], 0],
      ["mockup_first", [1], 0],
    ]);
    expect(bulkChecks([epic, manual, archived])).toEqual([]);
    expect(bulkAutoReview(all, true, false).map((t) => t.number)).toEqual([1]);
  });

  it("treats Default and Off alike for Sail", () => {
    const tasks = [task({ number: 1, sail: null }), task({ number: 2, sail: false }), task({ number: 3, sail: true })];
    expect(bulkSail(tasks, true).map((t) => t.number)).toEqual([1, 2]);
    expect(bulkSail(tasks, false).map((t) => t.number)).toEqual([3]);
  });

  it("ticks when a task checks with the user only where every card says the same", () => {
    const ticked = (tasks: TaskSummary[]) => bulkChecks(tasks).find((c) => c.chosen)?.choice ?? null;
    const asked = task({ number: 1, autoMerge: false });
    const never = task({ number: 2, autoMerge: true });
    expect(ticked([task({ number: 3 }), asked])).toBe("before_merge");
    expect(ticked([never])).toBe("never");
    expect(ticked([asked, never])).toBeNull();
    // An epic picked along has no such setting, so it doesn't count.
    expect(ticked([never, epic])).toBe("never");
    expect(bulkChecks([asked, never]).map((c) => c.change.map((t) => t.number))).toEqual([[1], [2], [1, 2]]);
  });

  it("offers each card's choices, and says which cards don't have one", () => {
    const inEpic = task({ number: 5, integrationBranch: "epic/9-checkout" });
    const rows = bulkChecks([plain, inEpic]).map((c) => [
      c.choice,
      c.change.map((t) => t.number),
      c.refused.map((t) => t.number),
    ]);
    expect(rows).toEqual([
      ["never", [1], [5]],
      ["before_merge", [], [5]],
      ["with_epic", [], [1]],
      ["mockup_first", [1, 5], []],
    ]);
    expect(bulkChecks([inEpic]).map((c) => c.choice)).toEqual(["with_epic", "mockup_first"]);
  });

  it("turns Sail on again for the flagged ones that still need approval, each as it was shown", () => {
    const gate = (version: string | null): TaskSummary["gate"] => ({
      origin: null,
      approval: null,
      needed: version !== null,
      version,
    });
    const tasks = [
      task({ number: 1, sail: true, gate: gate("one.engine") }),
      task({ number: 2, sail: true, gate: gate(null) }),
      task({ number: 3, sail: null, gate: gate("three.engine") }),
      task({ number: 4, sail: true, manual: true, gate: gate("four.engine") }),
    ];
    const on = bulkSail(tasks, true);
    expect(on.map((t) => t.number)).toEqual([1, 3]);
    expect(on.map((t) => sailUpdate(t, true))).toEqual([
      { sail: true, approving: "one.engine" },
      { sail: true, approving: "three.engine" },
    ]);
    expect(bulkSail(tasks, false).map((t) => t.number)).toEqual([1, 2]);
  });

  it("reads auto-review against the board's setting when the task inherits", () => {
    const tasks = [
      task({ number: 1, autoReview: null }),
      task({ number: 2, autoReview: true }),
      task({ number: 3, autoReview: false }),
    ];
    expect(bulkAutoReview(tasks, true, false).map((t) => t.number)).toEqual([1, 3]);
    expect(bulkAutoReview(tasks, false, false).map((t) => t.number)).toEqual([2]);
    expect(bulkAutoReview(tasks, true, true).map((t) => t.number)).toEqual([3]);
    expect(bulkAutoReview(tasks, false, true).map((t) => t.number)).toEqual([1, 2]);
  });
});
