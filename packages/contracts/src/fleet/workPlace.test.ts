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

  it("counts a machine that is gone as no choice, and picks none by itself", () => {
    expect(resolveWorkPlace("gone", "laptop", known)).toEqual({ machineId: "laptop", any: false, source: "project" });
    expect(resolveWorkPlace("gone", "gone", known)).toEqual({ machineId: null, any: false, source: null });
    expect(resolveWorkPlace(null, null, known)).toEqual({ machineId: null, any: false, source: null });
  });

  it("has no server to run it here", () => {
    expect(resolveWorkPlace("here", "engine", known)).toEqual({ machineId: "engine", any: false, source: "project" });
    expect(resolveWorkPlace(null, "here", known)).toEqual({ machineId: null, any: false, source: null });
  });

  it("takes Any machine from the automation or the project, the automation's own machine first", () => {
    expect(resolveWorkPlace("any", "engine", known)).toEqual({ machineId: null, any: true, source: "automation" });
    expect(resolveWorkPlace(null, "any", known)).toEqual({ machineId: null, any: true, source: "project" });
    expect(resolveWorkPlace("laptop", "any", known)).toEqual({ machineId: "laptop", any: false, source: "automation" });
  });

  it("keeps to the automation's list over the project's choice, and to it once its machines are gone", () => {
    const place = { machineId: null, any: true, source: "automation" };
    const except = { mode: "except", ids: ["engine"] };
    expect(resolveWorkPlace("except:engine", "engine", known)).toEqual({ ...place, list: except });
    expect(resolveWorkPlace("only:gone", "engine", known)).toEqual({ ...place, list: { mode: "only", ids: ["gone"] } });
  });

  it("keeps to the project's list, and to it once its machines are gone", () => {
    const list = { mode: "only", ids: ["gone"] };
    expect(resolveWorkPlace(null, "only:gone", known)).toEqual({ machineId: null, any: true, source: "project", list });
    expect(resolveWorkPlace("engine", "only:gone", known).list).toBeUndefined();
  });
});
