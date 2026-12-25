import { applyWhereWrites, whereInput, type SailMode, type SailModeRow, type SailOnMode } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { notLive, onCounts, pickedKeys, turnOnDetail, turnOnWrites } from "./turnOn.logic";

const item = (
  key: string,
  mode: SailMode = "inherit",
  extra: { alwaysOn?: boolean; blocked?: string | null; description?: string } = {},
) => ({
  automation: { key, alwaysOn: false, blocked: null, description: "Does a thing. And more.", ...extra },
  entry: { mode },
});
const items = [
  item("start_planned"),
  item("orchestrate", "preview"),
  item("review_prs", "on"),
  item("fix_prs"),
  item("merge_epic_prs"),
  item("auto_archive"),
  item("custom:a", "inherit", { blocked: "Needs its tool slot filled in" }),
  item("custom:b"),
  item("recurring", "inherit", { alwaysOn: true }),
];

describe("what the window lists and ticks", () => {
  it("lists what isn't live, one in Preview and one that can't start yet included, but nothing without a switch", () => {
    expect(notLive(items).map((i) => i.automation.key)).toEqual([
      "start_planned",
      "orchestrate",
      "fix_prs",
      "merge_epic_prs",
      "auto_archive",
      "custom:a",
      "custom:b",
    ]);
    expect(onCounts(items)).toEqual({ on: 1, preview: 1 });
  });

  it("ticks only what can go on: everything, or a set's", () => {
    expect(pickedKeys("all", items)).not.toContain("custom:a");
    expect(pickedKeys("all", items)).toContain("custom:b");
    expect(pickedKeys("assist", items)).toEqual(["fix_prs", "auto_archive"]);
    expect(pickedKeys("hands_off", items)).toEqual([
      "start_planned",
      "orchestrate",
      "fix_prs",
      "merge_epic_prs",
      "auto_archive",
    ]);
    expect(pickedKeys("all", [item("review_prs", "on")])).toEqual([]);
  });

  it("describes one in a set's words, any other in its first sentence", () => {
    expect(turnOnDetail(item("auto_archive"))).toBe("Archives tasks that have sat in Done a while.");
    expect(turnOnDetail(item("custom:b"))).toBe("Does a thing.");
  });
});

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

  it("goes to On from Preview, leaving what a project set for itself", () => {
    expect(after([row("board", null, "preview"), row("project", "a", "off")], "on")).toEqual({ board: "on", a: "off" });
  });

  it("writes nothing for one that is there already", () => {
    expect(turnOnWrites(whereInput([row("board", null, "on")], "x", PROJECTS, EPICS), "on")).toEqual([]);
    expect(turnOnWrites(whereInput([row("board", null, "preview")], "x", PROJECTS, EPICS), "preview")).toEqual([]);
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
