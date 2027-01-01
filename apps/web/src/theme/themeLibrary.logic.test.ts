import { describe, expect, it } from "vitest";
import { parseThemeLibrary } from "./themeLibrary.logic";

describe("parseThemeLibrary", () => {
  it("refuses to work on a saved value that isn't a list, so writing can't destroy it", () => {
    expect(() => parseThemeLibrary("{")).toThrow(/couldn't be read/);
    expect(() => parseThemeLibrary('{"a":1}')).toThrow(/couldn't be read/);
  });
});
