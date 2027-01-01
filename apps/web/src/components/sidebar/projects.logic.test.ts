import type { AttentionReason, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  clickProject,
  jumpToProject,
  projectAttention,
  reorderAmong,
  splitProjects,
  toggleProject,
  withListed,
} from "./projects.logic";

const plain = { ctrlKey: false, metaKey: false, altKey: false };
const ctrl = { ...plain, ctrlKey: true };
const cmd = { ...plain, metaKey: true };
const alt = { ...plain, altKey: true };

describe("clickProject", () => {
  it("shows the project alone, and every project on a second click", () => {
    expect(clickProject("a", [], plain, true)).toEqual({ scope: ["a"], jump: false });
    expect(clickProject("a", ["b", "c"], plain, true)).toEqual({ scope: ["a"], jump: false });
    expect(clickProject("a", ["a", "b"], plain, true)).toEqual({ scope: ["a"], jump: false });
    expect(clickProject("a", ["a"], plain, true)).toEqual({ scope: [], jump: false });
  });

  it("adds or removes it with Ctrl or ⌘", () => {
    expect(clickProject("b", ["a"], ctrl, true)).toEqual({ scope: ["a", "b"], jump: false });
    expect(clickProject("a", ["a", "b"], cmd, true)).toEqual({ scope: ["b"], jump: false });
    expect(clickProject("a", ["a"], ctrl, true)).toEqual({ scope: [], jump: false });
    expect(clickProject("a", [], ctrl, true)).toEqual({ scope: ["a"], jump: false });
  });

  it("adds a second project to the first by touch, and takes it out again", () => {
    const tap = { ...plain, touch: true };
    expect(clickProject("a", [], tap, true).scope).toEqual(["a"]);
    expect(clickProject("b", ["a"], tap, true).scope).toEqual(["a", "b"]);
    expect(clickProject("b", ["a", "b"], tap, true).scope).toEqual(["a"]);
  });

  it("jumps with Alt on the board, and only filters in the list", () => {
    expect(clickProject("a", [], alt, true)).toEqual({ scope: null, jump: true });
    expect(clickProject("a", [], alt, false)).toEqual({ scope: ["a"], jump: false });
  });
});

describe("jumpToProject", () => {
  it("leaves the scope alone when the project shows already", () => {
    expect(jumpToProject("a", [])).toEqual({ scope: null, jump: true });
    expect(jumpToProject("a", ["a", "b"])).toEqual({ scope: null, jump: true });
  });

  it("adds a project the scope leaves out", () => {
    expect(jumpToProject("c", ["a", "b"])).toEqual({ scope: ["a", "b", "c"], jump: true });
  });
});

describe("projectAttention", () => {
  const task = (projectId: string, ...severities: AttentionReason["severity"][]) =>
    ({ projectId, attention: severities.map((severity) => ({ severity })) }) as TaskSummary;

  it("keeps the worst of a project's tasks, in any order", () => {
    const worst = projectAttention([
      task("a", "error"),
      task("a", "warning"),
      task("b", "warning"),
      task("b", "warning", "error"),
      task("c", "warning"),
      task("d"),
    ]);
    expect([...worst]).toEqual([
      ["a", "error"],
      ["b", "error"],
      ["c", "warning"],
    ]);
  });
});

describe("toggleProject", () => {
  it("adds a project, takes it out, and goes back to every project with the last", () => {
    expect(toggleProject("a", []).scope).toEqual(["a"]);
    expect(toggleProject("b", ["a"]).scope).toEqual(["a", "b"]);
    expect(toggleProject("b", ["a", "b"]).scope).toEqual(["a"]);
    expect(toggleProject("a", ["a"]).scope).toEqual([]);
  });
});

describe("splitProjects", () => {
  const projects = ["a", "b", "c"].map((id) => ({ id }) as Project);
  const ids = (unlisted: string[]) => {
    const { listed, more } = splitProjects(projects, unlisted);
    return [listed.map((p) => p.id), more.map((p) => p.id)];
  };

  it("keeps lane order, and lists a project nobody left out", () => {
    expect(ids([])).toEqual([["a", "b", "c"], []]);
    expect(ids(["c", "a", "gone"])).toEqual([["b"], ["a", "c"]]);
  });
});

describe("withListed", () => {
  const all = ["a", "b", "c"];

  it("leaves a project out and lists it again", () => {
    expect(withListed(["c"], "a", false, all)).toEqual(["a", "c"]);
    expect(withListed(["a", "c"], "a", true, all)).toEqual(["c"]);
    expect(withListed(["a"], "a", false, all)).toEqual(["a"]);
  });

  it("drops projects that are gone", () => {
    expect(withListed(["gone"], "b", false, all)).toEqual(["b"]);
  });
});

describe("reorderAmong", () => {
  const all = ["a", "x", "b", "y", "c"];

  it("moves a project in the full list", () => {
    expect(reorderAmong(all, all, "a", "b")).toEqual(["x", "b", "a", "y", "c"]);
  });

  it("leaves the projects that aren't in the list where they are", () => {
    expect(reorderAmong(all, ["a", "b", "c"], "c", "a")).toEqual(["c", "x", "a", "y", "b"]);
  });

  it("changes nothing for a drop onto itself or outside the list", () => {
    expect(reorderAmong(all, ["a", "b"], "a", "a")).toBeNull();
    expect(reorderAmong(all, ["a", "b"], "a", "x")).toBeNull();
  });
});
