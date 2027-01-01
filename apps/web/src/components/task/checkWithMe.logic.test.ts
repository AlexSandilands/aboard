import { describe, expect, it } from "vitest";
import { checkDetail, explainsNewTaskCheck } from "./checkWithMe.logic";

describe("explainsNewTaskCheck", () => {
  it.each([
    ["never", true],
    ["with_epic", true],
    ["before_merge", false],
    ["mockup_first", false],
  ] as const)("%s: %s", (choice, explained) => {
    expect(explainsNewTaskCheck(choice)).toBe(explained);
  });
});

describe("checkDetail", () => {
  it("says nothing of the default, and explains the rest", () => {
    expect(checkDetail("before_merge")).toBeNull();
    for (const choice of ["never", "with_epic", "mockup_first"] as const) expect(checkDetail(choice)).toBeTruthy();
  });
});
