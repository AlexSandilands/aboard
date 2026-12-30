import { describe, expect, it } from "vitest";
import { explainsNewTaskCheck } from "./checkWithMe.logic";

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
