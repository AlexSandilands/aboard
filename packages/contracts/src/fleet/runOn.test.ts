import { describe, expect, it } from "vitest";
import {
  ANY_MACHINE,
  RUN_HERE,
  SetRunOnInput,
  codeMachineOf,
  goesAtPick,
  handsOverAtLaunch,
  movesForCode,
  resolveRunOn,
  runOnLocked,
} from "./runOn.ts";

const known = (id: string) => id === "engine" || id === "mini";

describe("SetRunOnInput", () => {
  it("takes a choice alone, or one that hands the task over", () => {
    expect(SetRunOnInput.parse({ runOn: null })).toEqual({ runOn: null });
    expect(SetRunOnInput.parse({ runOn: "engine", handOver: true })).toEqual({ runOn: "engine", handOver: true });
    expect(SetRunOnInput.parse({ runOn: "engine", handOver: true, approving: "a.b" }).approving).toBe("a.b");
    expect(SetRunOnInput.safeParse({ runOn: "engine", handOver: "yes" }).success).toBe(false);
    expect(SetRunOnInput.safeParse({ handOver: true }).success).toBe(false);
  });
});

describe("resolveRunOn", () => {
  it("takes the task's own choice first", () => {
    expect(resolveRunOn("mini", "engine", known)).toEqual({ machineId: "mini", source: "task", any: false });
    expect(resolveRunOn(RUN_HERE, "engine", known)).toEqual({ machineId: null, source: "task", any: false });
  });

  it("follows the project's default when the task has none", () => {
    expect(resolveRunOn(null, "engine", known)).toEqual({ machineId: "engine", source: "project", any: false });
    expect(resolveRunOn(undefined, RUN_HERE, known)).toEqual({ machineId: null, source: "project", any: false });
  });

  it("takes the epic's choice before the project's, and never this machine from it", () => {
    expect(resolveRunOn(null, "engine", known, "mini")).toEqual({ machineId: "mini", source: "epic", any: false });
    expect(resolveRunOn("engine", "engine", known, ANY_MACHINE)).toMatchObject({ machineId: "engine", source: "task" });
    expect(resolveRunOn(null, "engine", known, RUN_HERE)).toMatchObject({ machineId: "engine", source: "project" });
  });

  it("says Any machine, with no machine until the board picks one", () => {
    expect(resolveRunOn(ANY_MACHINE, "engine", known)).toEqual({ machineId: null, source: "task", any: true });
    expect(resolveRunOn(null, ANY_MACHINE, known, null)).toEqual({ machineId: null, source: "project", any: true });
  });

  it("skips a machine the board no longer has", () => {
    expect(resolveRunOn("gone", "engine", known)).toEqual({ machineId: "engine", source: "project", any: false });
    expect(resolveRunOn("gone", "gone too", known)).toEqual({ machineId: null, source: "board", any: false });
  });
});

describe("runOnLocked", () => {
  it("leaves a task in Backlog or Planned open", () => {
    expect(runOnLocked({ status: "backlog" })).toBe(false);
    expect(runOnLocked({ status: "planned", hold: null })).toBe(false);
  });

  it("leaves a started task no machine holds open, and locks one that is held or done", () => {
    expect(runOnLocked({ status: "in_progress" })).toBe(false);
    expect(runOnLocked({ status: "review", hold: null })).toBe(false);
    expect(runOnLocked({ status: "in_progress", hold: { machineId: "engine" } })).toBe(true);
    expect(runOnLocked({ status: "planned", hold: { machineId: "engine" } })).toBe(true);
    expect(runOnLocked({ status: "done" })).toBe(true);
  });
});

describe("handsOverAtLaunch", () => {
  it("is a code task in Backlog or Planned that no machine holds", () => {
    expect(handsOverAtLaunch({ status: "backlog" })).toBe(true);
    expect(handsOverAtLaunch({ status: "planned" })).toBe(true);
    expect(handsOverAtLaunch({ status: "in_progress" })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", hold: { machineId: "engine" } })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", kind: "epic" })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", manual: true })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", archivedAt: "2026-11-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("goesAtPick", () => {
  it("is a code task in In Progress or Review that no machine holds", () => {
    expect(goesAtPick({ status: "in_progress" })).toBe(true);
    expect(goesAtPick({ status: "review", hold: null })).toBe(true);
    for (const status of ["backlog", "planned", "done"]) expect(goesAtPick({ status })).toBe(false);
    expect(goesAtPick({ status: "in_progress", hold: { machineId: "engine" } })).toBe(false);
    expect(goesAtPick({ status: "in_progress", kind: "epic" })).toBe(false);
    expect(goesAtPick({ status: "in_progress", manual: true })).toBe(false);
    expect(goesAtPick({ status: "in_progress", archivedAt: "2026-11-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("movesForCode (#234)", () => {
  it("moves a started code task, or one a machine holds, for a session that writes code", () => {
    expect(movesForCode({ status: "in_progress" })).toBe(true);
    expect(movesForCode({ status: "review" })).toBe(true);
    expect(movesForCode({ status: "backlog", hold: { machineId: "engine" } })).toBe(true);
    // Before it starts, Run on picks the machine.
    expect(movesForCode({ status: "planned" })).toBe(false);
    expect(movesForCode({ status: "in_progress", kind: "epic" })).toBe(false);
    expect(movesForCode({ status: "in_progress", manual: true })).toBe(false);
    expect(movesForCode({ status: "done", archivedAt: "2026-11-01T00:00:00Z" })).toBe(false);
  });

  it("finds the task's code with the machine that holds it, else the board", () => {
    expect(codeMachineOf({ hold: { machineId: "engine" } })).toBe("engine");
    expect(codeMachineOf({ hold: null })).toBeNull();
  });
});
