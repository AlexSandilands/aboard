import { describe, expect, it } from "vitest";
import { appliedProjectScope } from "~/components/board/boardFilters.logic";
import { newTaskIntent } from "./newTask.logic";

describe("newTaskIntent", () => {
  it("starts in the project when exactly one is shown", () => {
    expect(newTaskIntent(["a"])).toEqual({ kind: "new-task", projectId: "a" });
  });

  it("asks which project when several are shown, or all of them", () => {
    expect(newTaskIntent(["a", "b"])).toEqual({ kind: "new-task", projectId: undefined });
    expect(newTaskIntent([])).toEqual({ kind: "new-task", projectId: undefined });
  });

  it("asks which project while In progress only sets a one-project filter aside", () => {
    expect(newTaskIntent(appliedProjectScope(["a"], true))).toEqual({ kind: "new-task", projectId: undefined });
    expect(newTaskIntent(appliedProjectScope(["a"], false))).toEqual({ kind: "new-task", projectId: "a" });
  });
});
