import type { TaskStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { computeDrop, previewPlacement, type DropInput, type DropTask, type PlacementInput } from "./dnd.logic";

const dropTask = (id: string, rowId: string, status: TaskStatus): DropTask => ({
  id,
  rowId,
  status,
  projectId: "p",
  epicId: null,
});

const base = (overrides: Partial<DropInput>): DropInput => ({
  task: dropTask("a", "p", "planned"),
  target: { rowId: "p", status: "planned" },
  cellTaskIds: ["a", "b", "c"],
  overTaskId: null,
  ...overrides,
});

describe("computeDrop from the priority lane", () => {
  const fromPriority = (overrides: Partial<DropInput>): DropInput =>
    base({
      task: dropTask("a", "priority", "planned"),
      target: { rowId: "priority", status: "planned" },
      ...overrides,
    });

  it("changes column without a place, since positions don't compare across projects", () => {
    expect(computeDrop(fromPriority({ target: { rowId: "priority", status: "review" }, overTaskId: "b" }))).toEqual({
      kind: "move",
      status: "review",
    });
    expect(computeDrop(fromPriority({ overTaskId: "b" }))).toEqual({ kind: "noop" });
  });

  it("clears priority when dropped on its own project, placing it like any card there", () => {
    const own = { rowId: "p", status: "review" as const };
    expect(computeDrop(fromPriority({ target: own, cellTaskIds: ["x", "y"], overTaskId: "y" }))).toEqual({
      kind: "move",
      status: "review",
      afterId: "x",
      clearPriority: true,
    });
    expect(computeDrop(fromPriority({ target: { rowId: "p", status: "planned" }, cellTaskIds: [] }))).toEqual({
      kind: "noop",
      clearPriority: true,
    });
  });
});

describe("computeDrop", () => {
  it("rejects drops into another project's lane", () => {
    expect(computeDrop(base({ target: { rowId: "q", status: "planned" } }))).toEqual({ kind: "invalid" });
  });

  it("reorders down within a cell, landing after the hovered card", () => {
    expect(computeDrop(base({ overTaskId: "c" }))).toEqual({ kind: "move", status: "planned", afterId: "c" });
    expect(computeDrop(base({ overTaskId: "b" }))).toEqual({ kind: "move", status: "planned", afterId: "b" });
  });

  it("reorders up within a cell, landing before the hovered card", () => {
    const input = base({ task: dropTask("c", "p", "planned"), overTaskId: "a" });
    expect(computeDrop(input)).toEqual({ kind: "move", status: "planned", beforeId: "a" });
    expect(computeDrop({ ...input, overTaskId: "b" })).toEqual({ kind: "move", status: "planned", afterId: "a" });
  });

  describe("into another column, from the preview order", () => {
    const review = (cellTaskIds: string[], overTaskId: string | null = null) =>
      base({ target: { rowId: "p", status: "review" }, cellTaskIds, overTaskId });

    it("takes the hovered card's slot after sorting inside the new column", () => {
      expect(computeDrop(review(["a", "x", "y"], "y"))).toEqual({ kind: "move", status: "review", afterId: "y" });
      expect(computeDrop(review(["x", "y", "a"], "x"))).toEqual({ kind: "move", status: "review", beforeId: "x" });
    });

    it("moves into an empty column without neighbours", () => {
      expect(computeDrop(review(["a"]))).toEqual({ kind: "move", status: "review" });
    });

    it("moves into Done without neighbours, since Done is newest-first", () => {
      const input = base({ target: { rowId: "p", status: "done" }, cellTaskIds: ["a", "x"], overTaskId: "x" });
      expect(computeDrop(input)).toEqual({ kind: "move", status: "done" });
    });
  });
});

describe("previewPlacement", () => {
  const input = (overrides: Partial<PlacementInput>): PlacementInput => ({
    task: dropTask("a", "p", "planned"),
    target: { rowId: "p", status: "review" },
    cellTaskIds: ["x", "y"],
    overTaskId: null,
    placeAfter: false,
    ...overrides,
  });
  const at = (status: TaskStatus, index: number) => ({ taskId: "a", rowId: "p", status, index });

  it("always puts the card at the top of Done", () => {
    const done = input({ target: { rowId: "p", status: "done" }, overTaskId: "y", placeAfter: true });
    expect(previewPlacement(done)).toEqual(at("done", 0));
  });
});
