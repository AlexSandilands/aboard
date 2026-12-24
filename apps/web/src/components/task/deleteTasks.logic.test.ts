import { describe, expect, it } from "vitest";
import { deleteConfirmText, deletedToastTitle, epicTasksLabel } from "./deleteTasks.logic";

const task = (number: number, kind: "task" | "epic" = "task") => ({
  id: `t${number}`,
  number,
  title: `Task ${number}`,
  kind,
});

describe("deleteConfirmText", () => {
  it("names one task and says how long the trash keeps it", () => {
    expect(deleteConfirmText([task(4)], 30)).toEqual({
      title: "Delete #4?",
      description:
        '"Task 4" goes to the trash with its plan, links and Logbook. You can restore it from Settings → Tasks → Recently deleted for 30 days.',
      confirmLabel: "Delete",
    });
  });

  it("counts several tasks", () => {
    const text = deleteConfirmText([task(1), task(2)], 1);
    expect(text.title).toBe("Delete 2 tasks?");
    expect(text.confirmLabel).toBe("Delete 2 tasks");
    expect(text.description).toMatch(/for 1 day\.$/);
  });
});

describe("epicTasksLabel", () => {
  it("asks only for one epic that has tasks", () => {
    expect(epicTasksLabel([task(1, "epic")], 3)).toBe("Also delete its 3 tasks");
    expect(epicTasksLabel([task(1, "epic")], 1)).toBe("Also delete its task");
    expect(epicTasksLabel([task(1, "epic")], 0)).toBeNull();
    expect(epicTasksLabel([task(1)], 3)).toBeNull();
    expect(epicTasksLabel([task(1, "epic"), task(2)], 3)).toBeNull();
  });
});

describe("deletedToastTitle", () => {
  it("says what went", () => {
    expect(deletedToastTitle([task(4)], ["t4"])).toBe("Deleted #4");
    expect(deletedToastTitle([task(4, "epic")], ["t4", "a", "b"])).toBe("Deleted #4 and its 2 tasks");
    expect(deletedToastTitle([task(4, "epic")], ["t4", "a"])).toBe("Deleted #4 and its 1 task");
    expect(deletedToastTitle([task(1), task(2)], ["t1", "t2"])).toBe("Deleted 2 tasks");
  });
});

describe("deleting a task a machine holds", () => {
  it("says the same as for any other: it goes at once, with nothing to give back", () => {
    const held = { ...task(7), hold: { machineId: "m1", machineName: "engine", since: "2026-11-29T10:00:00.000Z" } };
    expect(deleteConfirmText([held], 30)).toEqual(deleteConfirmText([task(7)], 30));
    expect(deleteConfirmText([held, task(8)], 30)).toEqual(deleteConfirmText([task(7), task(8)], 30));
  });
});
