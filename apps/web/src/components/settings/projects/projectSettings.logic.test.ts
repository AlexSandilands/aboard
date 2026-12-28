import { describe, expect, it } from "vitest";
import { projectRunOnOptions, projectSettings } from "./projectSettings.logic";

const repository = { workspaceRoot: null, repository: "github.com/acme/shop", onMachine: null };
const folder = { workspaceRoot: null, repository: null, onMachine: { machineId: "m1", folder: "/home/me/notes" } };
const neither = { workspaceRoot: null, repository: null, onMachine: null };
const has = (
  project: Parameters<typeof projectSettings>[0],
  over: Partial<Parameters<typeof projectSettings>[1]> = {},
) => {
  const all = projectSettings(project, { general: false, machines: 2, boards: { canManage: true }, ...over });
  return Object.entries(all).flatMap(([name, shown]) => (shown ? [name] : []));
};

describe("projectSettings", () => {
  it("lets a repository's project run anywhere, once there are two machines to choose from", () => {
    expect(has(repository)).toEqual(["repository", "targetBranch", "placed", "runOn", "checks", "move"]);
    for (const machines of [0, 1]) expect(has(repository, { machines })).not.toContain("runOn");
    expect(has({ ...repository, runOn: "m1" }, { machines: 1 })).not.toContain("runOn");
  });

  it("still lets one with a list, or Any machine, change it once one machine is left, which it may leave out", () => {
    for (const runOn of ["except:m1", "only:gone,lost", "any"]) {
      expect(has({ ...repository, runOn }, { machines: 1 })).toContain("runOn");
    }
  });

  it("keeps a project known by a folder to its machine", () => {
    expect(has(folder)).toEqual(["onMachine", "repository", "checks", "move"]);
  });

  it("asks a project with neither for one of them", () => {
    expect(has(neither)).toEqual(["onMachine", "repository", "move"]);
  });

  it("has none of them for General, which can't move, until it is given a repository", () => {
    expect(has(neither, { general: true })).toEqual([]);
    expect(has(repository, { general: true })).toEqual(["repository", "targetBranch", "placed", "runOn", "checks"]);
  });

  it("moves a project only for whoever can manage the boards", () => {
    expect(has(repository, { boards: { canManage: false } })).not.toContain("move");
    expect(has(repository, { boards: undefined })).not.toContain("move");
  });
});

describe("projectRunOnOptions", () => {
  const option = (value: string | null) => ({ value, label: "", detail: "", disabled: false, needsSetUp: false });
  const offered = (machines: number) =>
    projectRunOnOptions([null, "here", "any", "m1"].map(option), machines).map((o) => o.value);

  it("leaves out the project default, which is what it sets", () => {
    expect(offered(2)).toEqual(["here", "any", "m1"]);
  });

  it("leaves out No machine with one machine, which the project would get instead", () => {
    expect(offered(1)).toEqual(["any", "m1"]);
  });
});
