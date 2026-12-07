import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  closeCandidates,
  closeDialogTitle,
  closeEpicConfirmText,
  epicOpenTasks,
  resolutionLabel,
} from "./resolution.logic";

const task = (number: number, title: string, projectId = "p") =>
  ({ id: `t${number}`, number, title, projectId }) as TaskSummary;

describe("resolutionLabel", () => {
  const by = { id: "t4", number: 4, title: "Ship it" };
  it("names the delivering task", () => {
    expect(resolutionLabel({ resolution: "completed", resolvedBy: by })).toBe("Done by #4");
    expect(resolutionLabel({ resolution: "duplicate", resolvedBy: by })).toBe("Duplicate of #4");
  });
  it("copes with a deleted delivering task and open tasks", () => {
    expect(resolutionLabel({ resolution: "completed", resolvedBy: null })).toBe("Done elsewhere");
    expect(resolutionLabel({ resolution: "wont_do", resolvedBy: null })).toBe("Won't do");
    expect(resolutionLabel({ resolution: null, resolvedBy: null })).toBeNull();
  });
});

describe("closeDialogTitle", () => {
  it("reads per resolution", () => {
    expect(closeDialogTitle([{ number: 20 }], "completed")).toBe("Close #20 as done by…");
    expect(closeDialogTitle([{ number: 20 }], "duplicate")).toBe("Close #20 as a duplicate of…");
    expect(closeDialogTitle([{ number: 20 }, { number: 21 }], "completed")).toBe("Close 2 tasks as done by…");
  });
});

describe("closeCandidates", () => {
  const self = task(20, "Search titles");
  const tasks = [self, task(4, "Ship search"), task(7, "Dark mode"), task(9, "Search other", "q")];

  it("excludes every task being closed", () => {
    const other = task(21, "Other search");
    expect(closeCandidates([...tasks, other], [self, other], "").map((t) => t.number)).toEqual([7, 4, 9]);
  });

  it("excludes the task itself and puts its own project first, newest first", () => {
    expect(closeCandidates(tasks, [self], "").map((t) => t.number)).toEqual([7, 4, 9]);
  });
  it("matches #number, bare number and every title word", () => {
    expect(closeCandidates(tasks, [self], "#4").map((t) => t.number)).toEqual([4]);
    expect(closeCandidates(tasks, [self], "7").map((t) => t.number)).toEqual([7]);
    expect(closeCandidates(tasks, [self], "search ship").map((t) => t.number)).toEqual([4]);
    expect(closeCandidates(tasks, [self], "search").map((t) => t.number)).toEqual([4, 9]);
  });
});

describe("closing an epic", () => {
  const epic = { id: "e", number: 3, title: "Epic" };
  const child = (number: number, status: TaskSummary["status"], archivedAt: string | null = null) =>
    ({ ...task(number, `T${number}`), parent: epic, status, archivedAt }) as TaskSummary;

  it("lists the epic's open, unarchived tasks in number order", () => {
    const tasks = [child(9, "planned"), child(5, "in_progress"), child(6, "done"), child(7, "review", "2026-01-01")];
    const loose = { ...task(8, "Loose"), parent: null, status: "planned", archivedAt: null } as TaskSummary;
    expect(epicOpenTasks([...tasks, loose], "e").map((t) => t.number)).toEqual([5, 9]);
  });

  it("says what closes with it, per resolution", () => {
    const one = closeEpicConfirmText(epic, [{ number: 5 }], "wont_do", null);
    expect(one).toMatchObject({ title: "Close #3 as won't do?", confirmLabel: "Close both" });
    expect(one.description).toMatch(/^Closing #3 also closes its open task as won't do/);
    const two = closeEpicConfirmText(epic, [{ number: 5 }, { number: 9 }], "duplicate", { number: 12 });
    expect(two).toMatchObject({ title: "Close #3 as a duplicate of #12?", confirmLabel: "Close all 3" });
    expect(two.description).toMatch(/its 2 open tasks/);
    expect(closeEpicConfirmText(epic, [{ number: 5 }], "completed", { number: 12 }).title).toBe(
      "Close #3 as done by #12?",
    );
  });

  it("leaves the epic's own tasks out of the picker", () => {
    const tasks = [child(5, "planned"), task(8, "Other")];
    expect(closeCandidates(tasks, [{ id: "e", projectId: "p" }], "").map((t) => t.number)).toEqual([8]);
  });
});
