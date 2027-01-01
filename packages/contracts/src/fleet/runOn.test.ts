import { describe, expect, it } from "vitest";
import { ANY_MACHINE, RUN_HERE, listAllows, resolveRunOn } from "./runOn.ts";

const known = (id: string) => id === "engine" || id === "mini";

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
});

describe("a list of machines (ADR 0054)", () => {
  const only = (...ids: string[]) => ({ mode: "only" as const, ids });
  const except = (...ids: string[]) => ({ mode: "except" as const, ids });

  it("lets only its machines take the task, or any but them", () => {
    expect(listAllows(only("a"), "a")).toBe(true);
    expect(listAllows(only("a"), "b")).toBe(false);
    expect(listAllows(except("a"), "a")).toBe(false);
    expect(listAllows(except("a"), "added later")).toBe(true);
    expect(listAllows(undefined, "a")).toBe(true);
  });
});
