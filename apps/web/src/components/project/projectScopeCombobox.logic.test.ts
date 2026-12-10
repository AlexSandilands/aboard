import { describe, expect, it } from "vitest";
import { ALL_PROJECTS_VALUE as ALL, nextProjectScope, reorderFromMenuDrop } from "./projectScopeCombobox.logic";

describe("nextProjectScope", () => {
  it("ticks just that project when one is picked while All projects is shown", () => {
    expect(nextProjectScope([ALL], [ALL, "b"])).toEqual(["b"]);
  });

  it("clears the scope when All projects is picked while projects are ticked", () => {
    expect(nextProjectScope(["a", "b"], ["a", "b", ALL])).toEqual([]);
  });

  it("stays on the whole board when All projects is picked while it is shown", () => {
    expect(nextProjectScope([ALL], [])).toEqual([]);
  });

  it("adds to and removes from a subset", () => {
    expect(nextProjectScope(["a"], ["a", "c"])).toEqual(["a", "c"]);
    expect(nextProjectScope(["a", "c"], ["a"])).toEqual(["a"]);
  });

  it("is the whole board when the last project is unticked", () => {
    expect(nextProjectScope(["a"], [])).toEqual([]);
  });
});

describe("reorderFromMenuDrop", () => {
  const ids = ["a", "b", "c", "d"];

  it("moves a project down onto another", () => {
    expect(reorderFromMenuDrop(ids, "a", "c", "")).toEqual(["b", "c", "a", "d"]);
  });

  it("moves a project up onto another", () => {
    expect(reorderFromMenuDrop(ids, "d", "b", "")).toEqual(["a", "d", "b", "c"]);
  });

  it("ignores a drop onto itself or nowhere", () => {
    expect(reorderFromMenuDrop(ids, "b", "b", "")).toBeNull();
    expect(reorderFromMenuDrop(ids, "b", null, "")).toBeNull();
  });

  it("ignores the All projects row", () => {
    expect(reorderFromMenuDrop(ids, ALL, "b", "")).toBeNull();
    expect(reorderFromMenuDrop(ids, "b", ALL, "")).toBeNull();
  });

  it("ignores drops while a search narrows the list", () => {
    expect(reorderFromMenuDrop(ids, "a", "c", "ab")).toBeNull();
    expect(reorderFromMenuDrop(ids, "a", "c", "  ")).toEqual(["b", "c", "a", "d"]);
  });
});
