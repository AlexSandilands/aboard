import { LEGACY_SECTION_ORDER } from "./sections.logic";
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
  it("pins jump on top of the pins saved before it existed, in menu order", () => {
    expect(migrateTaskPanelPrefs({ pinnedActions: ["copy-link", "plan"], sections: { order: ["plan"] } }, 0)).toEqual({
      pinnedActions: ["jump", "plan", "copy-link"],
      sections: { order: ["plan"] },
    });
    expect(migrateTaskPanelPrefs({ pinnedActions: [] }, 0)).toEqual({
      pinnedActions: ["jump"],
      sections: { order: LEGACY_SECTION_ORDER },
    });
  });
  it("copes with a save that has no pins or isn't an object", () => {
    expect(migrateTaskPanelPrefs({ sections: {} }, 0)).toEqual({
      sections: { order: LEGACY_SECTION_ORDER },
      pinnedActions: ["jump"],
    });
    expect(migrateTaskPanelPrefs(null, 0)).toEqual({
      pinnedActions: ["jump"],
      sections: { order: LEGACY_SECTION_ORDER },
    });
  });
  it("leaves a current save alone, so an unpinned jump stays unpinned", () => {
    const saved = { pinnedActions: ["plan"], sections: {} };
    expect(migrateTaskPanelPrefs(saved, 3)).toBe(saved);
  });
  it("renames the Autopilot and Activity sections everywhere a layout names them", () => {
    const sections = {
      order: ["activity", "plan", "autopilot"],
      hidden: ["autopilot"],
      collapsed: { activity: false, plan: true },
      columns: { autopilot: "main" },
    };
    expect(migrateTaskPanelPrefs({ pinnedActions: ["plan"], sections, runsFolded: true }, 2)).toEqual({
      pinnedActions: ["plan"],
      sections: {
        order: ["logbook", "plan", "sail"],
        hidden: ["sail"],
        collapsed: { logbook: false, plan: true },
        columns: { sail: "main" },
      },
      runsFolded: true,
    });
  });
  it("keeps the old section order for a layout saved without one, and any order the user saved", () => {
    expect(migrateTaskPanelPrefs({ pinnedActions: ["plan"] }, 1)).toEqual({
      pinnedActions: ["plan"],
      sections: { order: LEGACY_SECTION_ORDER },
    });
    expect(migrateTaskPanelPrefs({ sections: { order: [] } }, 1)).toEqual({
      sections: { order: LEGACY_SECTION_ORDER },
    });
    expect(
      migrateTaskPanelPrefs(
        { sections: { hidden: ["plan"], collapsed: { links: true }, columns: { plan: "rail" } } },
        1,
      ),
    ).toEqual({
      sections: {
        hidden: ["plan"],
        collapsed: { links: true },
        columns: { plan: "rail" },
        order: LEGACY_SECTION_ORDER,
      },
    });
    const saved = { sections: { order: ["plan", "labels"] } };
    expect(migrateTaskPanelPrefs(saved, 1)).toEqual(saved);
  });
});
