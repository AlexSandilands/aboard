import { describe, expect, it } from "vitest";
import { ApiError } from "~/lib/api";
import { taskGone } from "./taskGone.logic";

const movedAway = {
  pointer: {
    taskId: "t1",
    number: 1,
    numberPrefix: "",
    title: "Wishlist",
    board: { id: "personal", name: "Personal" },
    toNumber: 57,
    toNumberPrefix: "",
    at: "2026-12-01T00:00:00.000Z",
  },
  now: null,
};

describe("taskGone", () => {
  // code-web-astra F3: a task moved to another board kept its old detail in the source tab.
  it("says a task moved away when the server answers NOT_FOUND with where it went, whatever is cached", () => {
    const error = new ApiError("NOT_FOUND", "gone", 404, { movedAway });
    expect(taskGone(error)).toEqual({ kind: "moved", moved: movedAway });
  });

  it("says not found for a plain NOT_FOUND", () => {
    expect(taskGone(new ApiError("NOT_FOUND", "gone", 404))).toEqual({ kind: "notFound" });
  });

  it("keeps the cached task for any other error", () => {
    expect(taskGone(new ApiError("INTERNAL", "boom", 500))).toBeNull();
    expect(taskGone(new Error("offline"))).toBeNull();
    expect(taskGone(null)).toBeNull();
  });
});
