import { describe, expect, it } from "vitest";
import { isThemeColor } from "./color";

describe("isThemeColor", () => {
  it("refuses anything that could escape a custom property", () => {
    for (const value of ["var(--x)", "red; color: blue", "rgb(calc(1) 2 3)", "#12345", "", 4]) {
      expect(isThemeColor(value)).toBe(false);
    }
  });
});
