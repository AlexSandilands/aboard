import { describe, expect, it } from "vitest";
import { resolveWorkPlace } from "./workPlace.ts";

const known = (id: string) => id === "engine" || id === "laptop";

describe("where work without a task runs", () => {
  it("takes the automation's machine, then the project's", () => {
    expect(resolveWorkPlace("engine", "laptop", known)).toEqual({ machineId: "engine", source: "automation" });
    expect(resolveWorkPlace(null, "laptop", known)).toEqual({ machineId: "laptop", source: "project" });
  });

  it("counts a machine that is gone as no choice, and picks none by itself", () => {
    expect(resolveWorkPlace("gone", "laptop", known)).toEqual({ machineId: "laptop", source: "project" });
    expect(resolveWorkPlace("gone", "gone", known)).toEqual({ machineId: null, source: null });
    expect(resolveWorkPlace(null, null, known)).toEqual({ machineId: null, source: null });
  });

  it("has no server to run it here", () => {
    expect(resolveWorkPlace("here", "engine", known)).toEqual({ machineId: "engine", source: "project" });
    expect(resolveWorkPlace(null, "here", known)).toEqual({ machineId: null, source: null });
  });
});
