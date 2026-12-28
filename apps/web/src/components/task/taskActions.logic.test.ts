import { describe, expect, it } from "vitest";
import { menuActions, migrateTaskPanelPrefs, normalizePins, pinnedButtons, togglePin } from "./taskActions.logic";

const open = { resolution: null, archivedAt: null, status: "in_progress", kind: "task" } as const;

describe("normalizePins", () => {
  it("keeps menu order and drops duplicates and unknown ids", () => {
    expect(normalizePins(["copy-link", "plan", "plan", "delete", 3, null])).toEqual(["plan", "copy-link"]);
    // Copy aboard link left the menu; a pin of it saved before then is dropped.
    expect(normalizePins(["copy-reference", "plan"])).toEqual(["plan"]);
  });
});

describe("togglePin", () => {
  it("adds in menu order, whatever order pins were made", () => {
    expect(togglePin(["copy-link"], "plan")).toEqual(["plan", "copy-link"]);
    expect(togglePin(["plan", "copy-link"], "archive")).toEqual(["plan", "archive", "copy-link"]);
  });
  it("removes a pinned action", () => {
    expect(togglePin(["plan", "copy-link"], "plan")).toEqual(["copy-link"]);
  });
});

describe("menuActions", () => {
  it("offers reopen only on closed tasks", () => {
    expect(menuActions(open)).not.toContain("reopen");
    expect(menuActions({ ...open, resolution: "wont_do", status: "done" })).toContain("reopen");
  });
  it("offers jump first, archived tasks included: Show archived can put their card on the board", () => {
    expect(menuActions(open)[0]).toBe("jump");
    const archived = { ...open, archivedAt: "2026-10-14T00:00:00Z" };
    expect(menuActions(archived)[0]).toBe("jump");
    expect(menuActions({ ...archived, kind: "epic" })[0]).toBe("jump");
  });
  it("offers an epic no plan, and reopen only once it is closed", () => {
    const epic = { ...open, kind: "epic" } as const;
    expect(menuActions(epic)).toEqual(["jump", "archive", "copy-link"]);
    expect(menuActions({ ...epic, status: "done", resolution: "wont_do" })).toEqual([
      "jump",
      "reopen",
      "archive",
      "copy-link",
    ]);
    const archived = { ...epic, status: "done", resolution: "wont_do", archivedAt: "2026-10-14T00:00:00Z" } as const;
    expect(menuActions(archived)).not.toContain("reopen");
    expect(pinnedButtons(["archive"], { ...epic, status: "done" })).toEqual(["archive"]);
  });
});

describe("pinnedButtons", () => {
  it("shows pins that apply to the task, in menu order", () => {
    expect(pinnedButtons(["copy-link", "reopen", "plan"], open)).toEqual(["plan", "copy-link"]);
  });
  it("shows jump leftmost", () => {
    expect(pinnedButtons(["plan", "jump"], open)).toEqual(["jump", "plan"]);
  });
  it("leaves archive to the top bar on unarchived done tasks", () => {
    expect(pinnedButtons(["archive"], { ...open, status: "done" })).toEqual([]);
    expect(pinnedButtons(["archive"], { ...open, status: "done", archivedAt: "2026-10-14T00:00:00Z" })).toEqual([
      "archive",
    ]);
    expect(pinnedButtons(["archive"], open)).toEqual(["archive"]);
  });
});

describe("migrateTaskPanelPrefs", () => {
  const fresh = { showSideNav: false };

  it("pins jump on top of the pins saved before it existed, in menu order", () => {
    expect(migrateTaskPanelPrefs({ pinnedActions: ["copy-link", "plan"] }, 0)).toEqual({
      ...fresh,
      pinnedActions: ["jump", "plan", "copy-link"],
    });
  });
  it("copes with a save that has no pins or isn't an object", () => {
    for (const saved of [{ sections: {} }, null, "x"]) {
      expect(migrateTaskPanelPrefs(saved, 0)).toEqual({ ...fresh, pinnedActions: ["jump"] });
    }
  });
  it("drops the old panel's layout and its side nav, and keeps the rest", () => {
    const sections = { order: ["plan", "labels"], hidden: ["plan"], collapsed: { links: true } };
    const saved = { pinnedActions: ["plan"], sections, showSideNav: true, runsFolded: true };
    for (const version of [1, 2, 3]) {
      expect(migrateTaskPanelPrefs(saved, version)).toEqual({ ...fresh, pinnedActions: ["plan"], runsFolded: true });
    }
  });
  it("leaves a current save alone", () => {
    const saved = { pinnedActions: ["plan"], sections: { hidden: ["plan"] }, showSideNav: true };
    expect(migrateTaskPanelPrefs(saved, 4)).toEqual(saved);
  });
});
