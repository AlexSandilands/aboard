import type { ImportProject, ImportTask } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MOVE_FILTERS,
  blockedReason,
  filterOfferedTasks,
  hiddenPickCount,
  matchNote,
  projectMap,
  projectTargets,
  selectAllState,
  taskNote,
} from "./moveTasks.logic";

const task = (overrides: Partial<ImportTask> = {}): ImportTask => ({
  taskId: "t1",
  number: 4,
  title: "Feature",
  status: "in_progress",
  kind: "task",
  projectId: "p1",
  archived: false,
  onBoard: "no",
  busy: false,
  movedTo: null,
  ...overrides,
});
const project = (overrides: Partial<ImportProject> = {}): ImportProject => ({
  id: "p1",
  title: "Alpha",
  remote: null,
  matchId: null,
  matchedBy: null,
  ...overrides,
});

describe("moving tasks from another machine", () => {
  it("blocks a move of a task a machine holds there, naming the machine", () => {
    const held = task({ busy: true, heldBy: "engine" });
    expect(blockedReason(held, "move")).toBe(
      "engine holds it there: take it back from engine on that board first, then move it",
    );
    expect(blockedReason(held, "copy")).toBeNull();
    expect(taskNote(held, "Alpha")).toBe("Alpha · in progress · held by engine there");
  });

  it("blocks tasks already here, and busy ones only for a move", () => {
    expect(blockedReason(task(), "move")).toBeNull();
    expect(blockedReason(task({ onBoard: "here" }), "copy")).toBe("Already on this board");
    expect(blockedReason(task({ busy: true }), "copy")).toBeNull();
    expect(blockedReason(task({ busy: true }), "move")).toMatch(/copy it/);
    expect(blockedReason(task({ onBoard: "archived" }), "move")).toBeNull();
    const gone = task({
      archived: true,
      movedTo: { machine: "desktop", number: 9 },
    });
    expect(blockedReason(gone, "move")).toBe("Moved to desktop #9: move it from there");
    expect(blockedReason(gone, "copy")).toBeNull();
  });

  it("describes a task", () => {
    expect(taskNote(task(), "Alpha")).toBe("Alpha · in progress");
    expect(taskNote(task({ archived: true, onBoard: "archived", busy: true }), null)).toBe(
      "Unknown project · archived there · replaces the archived copy here · busy there",
    );
  });

  it("maps only the projects of picked tasks, sending a choice only where one was made", () => {
    const projects = [
      project(),
      project({
        id: "p2",
        title: "Beta",
        matchId: "here-2",
        matchedBy: "name",
      }),
    ];
    const tasks = [task(), task({ taskId: "t2", projectId: "p2" })];
    expect(projectTargets(projects, tasks, new Set(["t2"]), {})).toEqual([{ project: projects[1], target: "here-2" }]);
    const both = projectTargets(projects, tasks, new Set(["t1", "t2"]), {
      p1: "here-1",
    });
    expect(both.map((t) => t.target)).toEqual(["here-1", "here-2"]);
    expect(projectMap(both)).toEqual({ p1: "here-1", p2: "here-2" });
    expect(projectMap(projectTargets(projects, tasks, new Set(["t1"]), {}))).toEqual({});
  });

  it("says how a project matched", () => {
    expect(matchNote(project({ matchedBy: "remote", remote: "github.com/me/a" }))).toBe("Same repo (github.com/me/a)");
    expect(matchNote(project())).toMatch(/pick one/);
  });

  describe("filtering the offered tasks", () => {
    const offered = [
      task({ taskId: "a", number: 3, title: "Fix login bug" }),
      task({
        taskId: "b",
        number: 12,
        title: "Add dark theme",
        projectId: "p2",
        status: "backlog",
      }),
      task({ taskId: "c", number: 7, title: "Old work", status: "done" }),
      task({ taskId: "d", number: 9, title: "Archived thing", archived: true }),
      task({ taskId: "e", number: 5, title: "Busy one", busy: true }),
      task({ taskId: "f", number: 120, title: "Login page" }),
    ];
    const ids = (filters: Partial<typeof DEFAULT_MOVE_FILTERS>, mode: "move" | "copy" = "move") =>
      filterOfferedTasks(offered, { ...DEFAULT_MOVE_FILTERS, ...filters }, mode).map((t) => t.taskId);
    const everything = {
      status: "all",
      hideArchived: false,
      hideUnavailable: false,
    } as const;

    it("shows open, available work by default, newest first", () => {
      expect(ids({})).toEqual(["f", "b", "a"]);
      expect(ids({}, "copy")).toEqual(["f", "b", "e", "a"]);
      expect(ids(everything)).toEqual(["f", "b", "d", "c", "e", "a"]);
    });

    it("searches by number with or without # and by title words in any case", () => {
      expect(ids({ ...everything, search: "#12" })).toEqual(["b"]);
      expect(ids({ ...everything, search: " 12 " })).toEqual(["b"]);
      expect(ids({ ...everything, search: "LOGIN" })).toEqual(["f", "a"]);
      expect(ids({ ...everything, search: "login bug" })).toEqual(["a"]);
      expect(ids({ ...everything, search: "nothing" })).toEqual([]);
    });

    it("filters by project and status", () => {
      expect(ids({ ...everything, project: "p2" })).toEqual(["b"]);
      expect(ids({ ...everything, status: "done" })).toEqual(["c"]);
      expect(ids({ ...everything, status: "not_done" })).toEqual(["f", "b", "d", "e", "a"]);
    });

    it("hides archived and unavailable tasks only when asked", () => {
      expect(ids({ ...everything, hideArchived: true })).not.toContain("d");
      expect(ids({ ...everything, hideUnavailable: true })).not.toContain("e");
      expect(ids({ ...everything, hideUnavailable: true }, "copy")).toContain("e");
    });

    it("says whether all, some or none of the selectable shown tasks are picked", () => {
      const shown = offered.filter((t) => ["a", "e", "f"].includes(t.taskId));
      expect(selectAllState(shown, new Set(), "move")).toBe("none");
      expect(selectAllState(shown, new Set(["a"]), "move")).toBe("some");
      // The busy task can't be moved, so it doesn't count against "all".
      expect(selectAllState(shown, new Set(["a", "f"]), "move")).toBe("all");
      expect(selectAllState(shown, new Set(["a", "f"]), "copy")).toBe("some");
      expect(selectAllState([], new Set(["a"]), "move")).toBe("none");
    });

    it("counts picked tasks the filters hide", () => {
      expect(hiddenPickCount(offered.slice(0, 1), new Set(["a", "b", "c"]))).toBe(2);
      expect(hiddenPickCount(offered, new Set(["a"]))).toBe(0);
    });
  });
});
