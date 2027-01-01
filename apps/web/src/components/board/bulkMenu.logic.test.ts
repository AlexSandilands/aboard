import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { sailUpdate } from "~/components/task/automation.logic";
import { bulkSail, pickedTasks } from "./bulkMenu.logic";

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
  it("resolves the pick to existing cards in number order, dropping deleted ones", () => {
    const tasks = [task({ number: 5 }), task({ number: 2 }), task({ number: 9 })];
    expect(pickedTasks(["t-5", "t-2", "t-gone"], tasks).map((t) => t.number)).toEqual([2, 5]);
  });
});

describe("bulk automation", () => {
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
});
