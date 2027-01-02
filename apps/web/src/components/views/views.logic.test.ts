import type { SavedView } from "@repo/contracts";
import { expect, it } from "vitest";
import { activeView } from "./views.logic";

it("finds a view without projects whichever are shown, after one that names them", () => {
  const any: SavedView = { id: "any", name: "Review", filters: { status: "review" } };
  const tied: SavedView = { id: "tied", name: "Review in two", filters: { status: "review", project: "p1,p2" } };
  const active = (project?: string) => activeView([any, tied], { status: "review", project })?.id;
  expect(active()).toBe("any");
  expect(active("p1")).toBe("any");
  expect(active("p2,p1")).toBe("tied");
  expect(activeView([tied], { status: "review" })).toBeNull();
});
