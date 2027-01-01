import type { WhereInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { headerLoss, scopeToggle } from "./where.logic";

const input = (
  boardMode: WhereInput["board"],
  p1: WhereInput["board"] = "inherit",
  e5: WhereInput["board"] = "inherit",
): WhereInput => ({
  board: boardMode,
  projects: [
    { id: "p1", title: "storefront", mode: p1 },
    { id: "p2", title: "docs", mode: "inherit" },
  ],
  epics: [{ id: "e5", number: 5, projectId: "p1", mode: e5 }],
});

describe("scopeToggle", () => {
  it("switches a project off with an override, and back on by following the board", () => {
    expect(scopeToggle(input("on"), { kind: "project", id: "p1" }, false)).toEqual([
      { target: { kind: "project", id: "p1" }, mode: "off" },
    ]);
    expect(scopeToggle(input("on", "off"), { kind: "project", id: "p1" }, true)).toEqual([
      { target: { kind: "project", id: "p1" }, mode: "inherit" },
    ]);
  });

  it("switches a project on under Only in… and off again without leaving a row", () => {
    expect(scopeToggle(input("inherit"), { kind: "project", id: "p1" }, true)).toEqual([
      { target: { kind: "project", id: "p1" }, mode: "on" },
    ]);
    expect(scopeToggle(input("inherit", "on"), { kind: "project", id: "p1" }, false)).toEqual([
      { target: { kind: "project", id: "p1" }, mode: "inherit" },
    ]);
  });

  it("switches an epic against its project, saved through the project", () => {
    expect(scopeToggle(input("on"), { kind: "epic", id: "e5" }, false)).toEqual([
      { target: { kind: "epic", id: "e5", projectId: "p1" }, mode: "off" },
    ]);
  });
});

describe("the table's header", () => {
  const where = (
    boardMode: WhereInput["board"],
    modes: Array<WhereInput["board"]>,
    epics: Array<WhereInput["board"]> = [],
  ) =>
    ({
      board: boardMode,
      projects: modes.map((mode, i) => ({ id: `p${i}`, title: `project ${i}`, mode })),
      epics: epics.map((mode, i) => ({ id: `e${i}`, number: i, projectId: "p0", mode })),
    }) satisfies WhereInput;
  const shown = ["p0", "p1", "p2"];

  it("warns before turning on over projects set Off, under a board that is off too", () => {
    expect(headerLoss(where("on", ["off", "off", "off"]), shown, true)).toEqual({
      projects: ["project 0", "project 1", "project 2"],
      epics: 0,
    });
    // The click would start it in a project someone excluded, though the row shows nothing yet.
    expect(headerLoss(where("off", ["off", "inherit", "inherit"]), shown, true)).toEqual({
      projects: ["project 0"],
      epics: 0,
    });
    expect(headerLoss(where("off", ["inherit", "inherit", "inherit"]), shown, true)).toBeNull();
  });
});
