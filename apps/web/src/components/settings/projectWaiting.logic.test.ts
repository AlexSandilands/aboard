import { describe, expect, it } from "vitest";
import { heldDeleteNote, heldInProject, projectWaitingText, projectWaitToast } from "./projectWaiting.logic";

const hold = (machineName: string) => ({ machineId: machineName, machineName, since: "2026-01-01", waiting: 0 });

describe("a project waiting for its held tasks", () => {
  const tasks = [
    { projectId: "p1", number: 12, numberPrefix: "", hold: hold("engine") },
    { projectId: "p1", number: 5, numberPrefix: "E", hold: hold("engine") },
    { projectId: "p1", number: 3, numberPrefix: "", hold: null },
    { projectId: "p2", number: 4, numberPrefix: "", hold: hold("laptop") },
  ];

  it("finds the project's held tasks and their machines, by number", () => {
    expect(heldInProject(tasks, "p1")).toEqual({ tasks: ["#12", "#E5"], machines: ["engine"] });
    expect(heldInProject(tasks, "p3")).toEqual({ tasks: [], machines: [] });
  });

  it("says what waits, and for whom", () => {
    const waiting = { taskIds: ["a", "b"], tasks: ["#12", "#E5"], machines: ["engine"], requestedAt: "now" };
    expect(projectWaitingText({ ...waiting, action: "delete" })).toBe("Deleted once engine gives back #12 and #E5");
    expect(projectWaitingText({ ...waiting, action: "archive", machines: ["engine", "laptop"] })).toBe(
      "Archived once engine and laptop give back #12 and #E5",
    );
    expect(projectWaitingText({ ...waiting, action: "archive", tasks: ["#12"], machines: [] })).toBe(
      "Archived once #12 is back from its machine",
    );
  });

  it("toasts only an archive or delete that waits", () => {
    expect(projectWaitToast(undefined)).toBeNull();
    expect(projectWaitToast({ title: "App" })).toBeNull();
    expect(
      projectWaitToast({
        title: "App",
        waiting: { action: "archive", taskIds: ["a"], tasks: ["#12"], machines: ["engine"], requestedAt: "now" },
      }),
    ).toEqual({
      title: "App is archived once engine gives back #12",
      description: "It stays on the board until then. Cancel it from the project's settings.",
    });
  });

  it("warns in the delete dialog when tasks are held", () => {
    expect(heldDeleteNote({ tasks: [], machines: [] })).toBeNull();
    expect(heldDeleteNote({ tasks: ["#12", "#E5"], machines: ["engine"] })).toBe(
      "engine holds #12 and #E5: the project is deleted once they are back, and stays on the board until then.",
    );
  });
});
