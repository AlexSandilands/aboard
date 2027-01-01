import { describe, expect, it } from "vitest";
import { ANY_MACHINE, RUN_HERE, listAllows, movesForCode, resolveRunOn } from "./runOn.ts";

describe("where a task runs", () => {
  const known = (id: string) => id === "engine" || id === "mini";

  it("is the first choice of the task, its epic and its project, and here with none", () => {
    const here = null;
    const any = "any";
    const rows: Array<[task: string | null, epic: string | null, project: string | null, string | null, string]> = [
      ["mini", "engine", "engine", "mini", "task"],
      [RUN_HERE, "mini", "engine", here, "task"],
      [ANY_MACHINE, "mini", "engine", any, "task"],
      [null, "mini", "engine", "mini", "epic"],
      [null, ANY_MACHINE, "engine", any, "epic"],
      // An epic never asks for this machine.
      [null, RUN_HERE, "engine", "engine", "project"],
      [null, null, "engine", "engine", "project"],
      [null, null, RUN_HERE, here, "project"],
      [null, null, ANY_MACHINE, any, "project"],
      [null, null, null, here, "board"],
    ];
    const resolved = rows.map(([task, epic, project]) => {
      const { machineId, any: isAny, source } = resolveRunOn(task, project, known, epic);
      // Any machine has none until the board picks one.
      expect(isAny && machineId).not.toBeTruthy();
      return [task, epic, project, isAny ? any : machineId, source];
    });
    expect(resolved).toEqual(rows);
  });

  it("is only a machine on its list, or any but those on it", () => {
    const ids = ["a"];
    const allowed = (list: Parameters<typeof listAllows>[0]) =>
      ["a", "b", "added later"].filter((id) => listAllows(list, id));
    expect(allowed({ mode: "only", ids })).toEqual(["a"]);
    expect(allowed({ mode: "except", ids })).toEqual(["b", "added later"]);
    expect(allowed(undefined)).toEqual(["a", "b", "added later"]);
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
});
