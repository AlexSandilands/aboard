import { describe, expect, it } from "vitest";
import { newTaskIntent } from "./newTask.logic";

describe("newTaskIntent", () => {
  it("starts in the project when exactly one is shown", () => {
    expect(newTaskIntent(["a"])).toEqual({ kind: "new-task", projectId: "a" });
  });

  it("asks which project when several are shown, or all of them", () => {
    expect(newTaskIntent(["a", "b"])).toEqual({ kind: "new-task", projectId: undefined });
    expect(newTaskIntent([])).toEqual({ kind: "new-task", projectId: undefined });
  });
});
