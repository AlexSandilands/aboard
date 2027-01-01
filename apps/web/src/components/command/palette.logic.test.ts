import { describe, expect, it } from "vitest";
import { issueImportRow, newTaskCheckFlags } from "./palette.logic";

describe("when a new task checks with the user", () => {
  const typed = { flow: "backlog", manual: false, issue: null } as const;
  const imported = { ...typed, issue: issueImportRow("https://github.com/acme/app/issues/45", "backlog") };

  // Lost on the way, the task would be merged without the user having seen it.
  it.each([
    ["typed", typed],
    ["imported from an issue", imported],
  ])("is sent as it was chosen, for one %s", (_, task) => {
    expect(newTaskCheckFlags("before_merge", task)).toEqual({ autoMerge: false, mockupFirst: false });
    expect(newTaskCheckFlags("mockup_first", task)).toEqual({ autoMerge: null, mockupFirst: true });
    expect(newTaskCheckFlags(null, task)).toEqual({});
  });
});
