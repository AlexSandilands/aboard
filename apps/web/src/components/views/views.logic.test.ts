import type { BoardFilterParams, SavedView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { activeView, addView, editView, viewToSave, withProjectChoice } from "./views.logic";

it("finds a view without projects whichever are shown, after one that names them", () => {
  const any: SavedView = { id: "any", name: "Review", filters: { status: "review" } };
  const tied: SavedView = { id: "tied", name: "Review in two", filters: { status: "review", project: "p1,p2" } };
  const active = (project?: string) => activeView([any, tied], { status: "review", project })?.id;
  expect(active()).toBe("any");
  expect(active("p1")).toBe("any");
  expect(active("p2,p1")).toBe("tied");
  expect(activeView([tied], { status: "review" })).toBeNull();
});

describe("saving and editing", () => {
  /** What is stored for a view saved from the board, or edited, with the choice as it starts or as it is changed to. */
  const stored = (saved: BoardFilterParams | undefined, board: BoardFilterParams, tied?: boolean) => {
    const start = viewToSave(saved, board);
    const { filters } = withProjectChoice(start.filters, tied ?? start.tied);
    const views = saved
      ? editView([{ id: "v", name: "Old", filters: saved }], "v", "New", filters)
      : addView([], "v", "New", filters);
    expect(views[0]?.name).toBe("New");
    return JSON.parse(JSON.stringify(views[0]?.filters)) as BoardFilterParams;
  };
  const review = { status: "review" };

  it("ties a new view to the board's projects only when asked", () => {
    expect(stored(undefined, { ...review, project: "p1" })).toEqual(review);
    expect(stored(undefined, { ...review, project: "p1" }, true)).toEqual({ ...review, project: "p1" });
  });

  it("keeps a view's own projects when it is edited, whether they exist or not, until it is freed", () => {
    const tied = { ...review, project: "gone" };
    expect(stored(tied, { project: "p2", labels: "ui" })).toEqual(tied);
    expect(stored(tied, {})).toEqual(tied);
    expect(stored(tied, { project: "p2" }, false)).toEqual(review);
  });

  it("ties a free view to the board's projects when asked", () => {
    expect(stored(review, { project: "p2" })).toEqual(review);
    expect(stored(review, { project: "p2" }, true)).toEqual({ ...review, project: "p2" });
  });

  it("always ties a view of nothing but projects, and has nothing to save once they are taken away", () => {
    expect(withProjectChoice({ project: "p1" }, false)).toMatchObject({ must: true, checked: true, empty: false });
    expect(stored({ project: "gone" }, { project: "p2" })).toEqual({ project: "gone" });
    expect(withProjectChoice({}, false)).toMatchObject({ must: false, empty: true });
  });
});
