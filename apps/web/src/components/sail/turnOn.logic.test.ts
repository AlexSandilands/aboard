import { applyWhereWrites, whereInput, type SailMode, type SailModeRow, type SailOnMode } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { turnOnWrites } from "./turnOn.logic";

describe("turnOnWrites", () => {
  const PROJECTS = ["a", "b", "c"].map((id) => ({ id, title: id }));
  const EPICS = [{ id: "e1", number: 1, projectId: "a" }];
  const row = (scopeKind: SailModeRow["scopeKind"], scopeId: string | null, mode: SailMode): SailModeRow => ({
    scopeKind,
    scopeId,
    automation: "x",
    mode,
  });
  const after = (rows: SailModeRow[], mode: SailOnMode) => {
    const input = whereInput(rows, "x", PROJECTS, EPICS);
    const next = applyWhereWrites(rows, "x", turnOnWrites(input, mode));
    return Object.fromEntries(next.map((r) => [r.scopeId ?? "board", r.mode]));
  };

  it("goes straight to On from off, everywhere but a project that switched it off", () => {
    expect(after([], "on")).toEqual({ board: "on" });
    expect(after([row("project", "a", "off"), row("project", "b", "preview")], "on")).toEqual({
      board: "on",
      a: "off",
    });
  });

  it("into Preview, takes no project or epic that is live back to Preview", () => {
    expect(
      after([row("project", "a", "on"), row("project", "b", "preview"), row("epic", "e1", "on")], "preview"),
    ).toEqual({ board: "preview", a: "on", e1: "on" });
  });

  it("into Preview, leaves an epic in Preview under a project that is live, which it would follow to On", () => {
    expect(after([row("project", "a", "on"), row("epic", "e1", "preview")], "preview")).toEqual({
      board: "preview",
      a: "on",
      e1: "preview",
    });
  });
});
