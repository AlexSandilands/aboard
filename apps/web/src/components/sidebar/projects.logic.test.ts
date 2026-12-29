import type { AttentionReason, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { clickProject, jumpToProject, projectAttention } from "./projects.logic";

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
