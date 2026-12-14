import { describe, expect, it, vi } from "vitest";
import { isTaskNumberParam, resolveTaskNumber } from "./taskNumberLink.logic";

const UUID = "9bf0e689-076f-4985-ad12-a06521d6caca";

describe("isTaskNumberParam", () => {
  it("tells a number from a uuid", () => {
    for (const ref of ["378", "E7", "e7"]) expect(isTaskNumberParam(ref)).toBe(true);
    for (const ref of [UUID, "", "nope", undefined]) expect(isTaskNumberParam(ref)).toBe(false);
  });
});

describe("resolveTaskNumber", () => {
  it.each(["378", "E7"])("swaps %s for the task's uuid and keeps the other params", async (task) => {
    const lookUp = vi.fn<(ref: string) => Promise<{ id: string }>>(async () => ({ id: UUID }));
    const search = { task, project: "p1,p2", labels: "ui", expanded: true };
    expect(await resolveTaskNumber(search, lookUp)).toEqual({ ...search, task: UUID });
    expect(lookUp).toHaveBeenCalledExactlyOnceWith(task);
  });

  it("leaves an unknown number to the panel", async () => {
    expect(await resolveTaskNumber({ task: "9999" }, () => Promise.reject(new Error("NOT_FOUND")))).toBeNull();
  });

  it("looks nothing up for a uuid or no task", () => {
    const lookUp = vi.fn<(ref: string) => Promise<{ id: string }>>(async () => ({ id: UUID }));
    // Null itself, not a promise of it: the navigation stays synchronous.
    expect(resolveTaskNumber({ task: UUID }, lookUp)).toBeNull();
    expect(resolveTaskNumber({}, lookUp)).toBeNull();
    expect(lookUp).not.toHaveBeenCalled();
  });
});
