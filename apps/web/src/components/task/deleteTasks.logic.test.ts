import { describe, expect, it } from "vitest";
import { deleteConfirmText, deletedToastTitle, epicTasksLabel, waitingDeleteToast } from "./deleteTasks.logic";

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
        '"Task 4" goes to the trash with its plan, links and activity. You can restore it from Settings → Recently deleted for 30 days.',
      confirmLabel: "Delete",
    });
  });

  it("says an epic's tasks stay unless they go with it", () => {
    expect(deleteConfirmText([task(5, "epic")], 30).description).toMatch(/its tasks stay on the board unless they go/);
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
  const hold = { machineId: "m1", machineName: "engine", since: "2026-11-29T10:00:00.000Z", waiting: 0 };
  const held = { ...task(7), hold };

  it("says the machine gives it back first, or that it waits while the machine is offline", () => {
    expect(deleteConfirmText([held], 30).description).toMatch(
      /^engine gives "Task 7" back first, with everything it did\. Then it goes to the trash/,
    );
    expect(deleteConfirmText([held], 30, true).description).toMatch(
      /^engine holds "Task 7" and can't be reached now\. It's deleted once engine gives it back/,
    );
    expect(deleteConfirmText([held], 30, true, true).description).toMatch(
      /^engine holds "Task 7" and can't be reached now\. It's taken back as this board last saw it, then goes to the trash/,
    );
    expect(deleteConfirmText([held, task(8)], 30).description).toContain(
      "The one a machine holds goes once the machine gives it back.",
    );
  });

  it("says in the toast that it waits", () => {
    expect(waitingDeleteToast([held], ["t7"]).title).toBe("#7 is deleted once engine gives it back");
    expect(waitingDeleteToast([held, task(8)], ["t7"]).title).toBe(
      "1 of them is deleted once their machine gives them back",
    );
  });
});
