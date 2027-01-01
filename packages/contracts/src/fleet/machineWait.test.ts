import { describe, expect, it } from "vitest";
import { machineWait, type WaitMachine } from "./machineWait.ts";

const engine: WaitMachine = {
  name: "engine",
  connection: "connected",
  logins: [{ name: "claude", state: "ok", detail: null }],
  t3: null,
  readiness: null,
  runsSail: true,
  projectsSetUp: ["app"],
};
const app = { id: "app", title: "App", repository: "github.com/acme/app" };
const reasonOf = (machine: Partial<WaitMachine>, project: Parameters<typeof machineWait>[1] = app) =>
  machineWait({ ...engine, ...machine }, project, ["claude-code"])?.reason ?? null;

describe("why a machine can't take a task now", () => {
  it("says first that it doesn't take new work, whatever else holds it up", () => {
    expect(reasonOf({ takesWork: "no", connection: "unreachable" })).toBe("not-taking-work");
    expect(reasonOf({ takesWork: "yes" })).toBeNull();
    // Picking it is what it takes, so a task set to run on it goes there.
    expect(reasonOf({ takesWork: "picked" })).toBeNull();
  });

  it("is its version for a task with a target branch it doesn't know of, and not before it has said", () => {
    const wait = (branch: string | null, knowsTargetBranches: boolean | null, boardMade = false) =>
      machineWait({ ...engine, knowsTargetBranches }, app, ["claude-code"], { branch, source: "epic", boardMade });
    expect(wait("develop", false)).toMatchObject({ reason: "update", detail: expect.stringContaining("develop") });
    expect(wait("develop", true)).toBeNull();
    expect(wait("develop", null)).toBeNull();
    expect(wait(null, false)).toBeNull();
    // The board's own epic branches are older than target branches.
    expect(wait("epic/4-checkout", false, true)).toBeNull();
  });
});
