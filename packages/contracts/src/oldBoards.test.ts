import { describe, expect, it } from "vitest";
import { typedPathMatches } from "./oldBoards.ts";

describe("typedPathMatches", () => {
  it("needs the folder's path, with or without a slash at the end", () => {
    expect(typedPathMatches("/home/me/.board/", "/home/me/.board")).toBe(true);
    expect(typedPathMatches(" /home/me/.board ", "/home/me/.board")).toBe(true);
    expect(typedPathMatches("C:\\Users\\me\\.board\\", "C:\\Users\\me\\.board")).toBe(true);
    expect(typedPathMatches("/home/me", "/home/me/.board")).toBe(false);
    expect(typedPathMatches("", "/")).toBe(false);
  });
});
