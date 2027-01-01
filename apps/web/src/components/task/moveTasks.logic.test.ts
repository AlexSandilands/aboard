import { type TaskMovePreview } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { allPlaced, placed } from "./moveTasks.logic";

const shop = { id: "p1", title: "shop", tasks: 2 };
const there = { id: "q1", title: "Shop" };
const preview = (more: Partial<TaskMovePreview> = {}): TaskMovePreview => ({
  from: { id: "main", name: "Main" },
  to: { id: "personal", name: "Personal" },
  tasks: ["#12 Fix login", "#13 Add logo"],
  refusals: [],
  projects: [{ ...shop, into: there, match: { ...there, why: "repository" } }],
  targets: [there, { id: "q2", title: "General" }],
  assigned: "a",
  images: 0,
  missingImages: 0,
  lostLinks: [],
  sailOff: [],
  sailFlagsOff: [],
  branchesCleared: [],
  machinesCleared: [],
  renumbered: [],
  takenBack: [],
  ...more,
});

describe("the dialog", () => {
  it("shows a choice before the server has answered it, and moves only once every project has one", () => {
    const open = preview({
      projects: [
        { ...shop, into: null, match: null },
        { id: "p2", title: "blog", tasks: 1, into: there, match: { ...there, why: "id" } },
      ],
    });
    expect(allPlaced(open)).toBe(false);
    expect(placed(open, {}).map((p) => p.into?.id)).toEqual([undefined, "q1"]);
    expect(placed(open, { p1: "q2" }).map((p) => p.into?.id)).toEqual(["q2", "q1"]);
    // One that has gone since isn't a choice any more.
    expect(placed(open, { p1: "gone" }).map((p) => p.into?.id)).toEqual([undefined, "q1"]);
    expect(allPlaced({ projects: placed(open, { p1: "q2" }) })).toBe(true);
  });
});
