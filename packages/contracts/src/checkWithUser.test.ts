import { describe, expect, it } from "vitest";
import { mergesUnasked } from "./access/takeBack.ts";
import { checkChoice, checkFlags, isCheckChosen } from "./checkWithUser.ts";

describe("when a task checks with the user", () => {
  it("reads the two flags as one choice, and writes them back", () => {
    expect(checkChoice({})).toBe("before_merge");
    expect(checkChoice({ autoMerge: false })).toBe("before_merge");
    for (const choice of ["never", "before_merge", "mockup_first"] as const) {
      expect(checkChoice(checkFlags(choice))).toBe(choice);
      const { autoMerge, mockupFirst } = checkFlags(choice);
      expect(autoMerge === true && mockupFirst).toBe(false);
      expect(mergesUnasked({ autoMerge })).toBe(choice === "never" ? "flag" : null);
      expect(isCheckChosen(checkFlags(choice))).toBe(true);
    }
    expect(isCheckChosen({ autoMerge: null, mockupFirst: false })).toBe(false);
    expect(isCheckChosen(checkFlags("with_epic"))).toBe(false);
  });
});
