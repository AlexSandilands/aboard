import { describe, expect, it } from "vitest";
import { resolveWorkPlace } from "./workPlace.ts";

const known = (id: string) => id === "engine" || id === "laptop";

describe("where work without a task runs", () => {
  it("takes the automation's machine, then the project's", () => {
    expect(resolveWorkPlace("engine", "laptop", known)).toEqual({
      machineId: "engine",
      any: false,
      source: "automation",
    });
    expect(resolveWorkPlace(null, "laptop", known)).toEqual({ machineId: "laptop", any: false, source: "project" });
  });
});
