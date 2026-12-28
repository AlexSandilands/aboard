import { describe, expect, it } from "vitest";
import { machineWait, otherMachinesFolder, type WaitMachine } from "./machineWait.ts";
import type { ProviderId } from "../providers/providers.ts";
import { needsMachine } from "./runOn.ts";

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
  it("is nothing for one that is online, set up and signed in", () => {
    expect(reasonOf({})).toBeNull();
  });

  it("says first that it doesn't take new work, whatever else holds it up", () => {
    expect(reasonOf({ takesWork: "no", connection: "unreachable" })).toBe("not-taking-work");
    expect(reasonOf({ takesWork: "yes" })).toBeNull();
    // Picking it is what it takes, so a task set to run on it goes there.
    expect(reasonOf({ takesWork: "picked" })).toBeNull();
  });

  it("says that Cortex is about to update before what only an agent needs, which other work doesn't wait for", () => {
    expect(reasonOf({ heldForUpdate: true })).toBe("updating");
    expect(reasonOf({ heldForUpdate: true, projectsSetUp: [] })).toBe("not-set-up");
    const loggedOut = [{ name: "claude" as const, state: "logged-out" as const, detail: null }];
    expect(reasonOf({ heldForUpdate: true, logins: loggedOut })).toBe("updating");
    for (const inUse of [[], ["t3-code"]] satisfies ProviderId[][]) {
      const machine = { ...engine, heldForUpdate: true, logins: loggedOut };
      expect(machineWait(machine, app, inUse)?.reason).toBe("updating");
    }
  });

  it("names what is missing, its connection first", () => {
    const out = { logins: [{ name: "claude" as const, state: "logged-out" as const, detail: null }] };
    expect(reasonOf({ connection: "unreachable", ...out, projectsSetUp: [] })).toBe("offline");
    expect(reasonOf({ connection: "connecting" })).toBe("offline");
    expect(reasonOf({ connection: "revoked" })).toBe("offline");
    expect(reasonOf({ connection: "needs-update" })).toBe("update");
    expect(reasonOf({ runsSail: false })).toBe("update");
    expect(reasonOf({ projectsSetUp: [], ...out })).toBe("not-set-up");
    expect(reasonOf(out)).toBe("signed-out");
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

  it("holds a task only when no provider in use works there", () => {
    const out = [{ name: "claude" as const, state: "logged-out" as const, detail: null }];
    const t3 = (state: NonNullable<WaitMachine["t3"]>["state"]) =>
      ({ state, detail: null }) as NonNullable<WaitMachine["t3"]>;
    const agy = (state: "ok" | "missing") =>
      [{ id: "cli:antigravity", state, detail: null, fix: null }] as WaitMachine["readiness"];
    const wait = (machine: Partial<WaitMachine>, inUse: ProviderId[]) =>
      machineWait({ ...engine, logins: out, ...machine }, app, inUse)?.reason ?? null;

    expect(wait({ readiness: agy("ok") }, ["claude-code", "antigravity"])).toBeNull();
    expect(wait({ readiness: agy("missing") }, ["claude-code", "antigravity"])).toBe("signed-out");
    expect(wait({ t3: t3("connected") }, ["t3-code", "claude-code"])).toBeNull();
    expect(wait({ t3: t3("not-running") }, ["t3-code", "claude-code"])).toBe("signed-out");

    expect(wait({ t3: t3("connected") }, ["t3-code"])).toBeNull();
    expect(wait({ t3: null }, ["t3-code"])).toBeNull();
    expect(wait({ t3: t3("not-running") }, ["t3-code"])).toBe("t3");
    expect(machineWait({ ...engine, t3: t3("not-connected") }, app, ["t3-code"])?.detail).toContain(
      "T3 Code isn't connected",
    );
  });

  it("is the board itself when it has no provider on, unless it didn't say which it uses", () => {
    expect(machineWait(engine, app, [])).toMatchObject({ reason: "no-provider" });
    expect(machineWait(engine, app, undefined)).toBeNull();
  });

  it("stops nothing on what the machine hasn't said, or a project that needs no folder", () => {
    expect(reasonOf({ projectsSetUp: null, logins: null, runsSail: null })).toBeNull();
    expect(reasonOf({ projectsSetUp: [] }, { id: "general", title: "General", repository: null })).toBeNull();
    expect(reasonOf({ projectsSetUp: [] }, null)).toBeNull();
  });
});

describe("a project that is a folder on one machine", () => {
  const notes = {
    id: "notes",
    title: "Notes",
    repository: null,
    onMachine: { machineId: "m-1", folder: "/home/me/notes" },
  };

  it("runs on that machine without being set up there, and on no other", () => {
    expect(machineWait({ ...engine, id: "m-1", projectsSetUp: [] }, notes, ["claude-code"])).toBeNull();
    expect(machineWait({ ...engine, id: "m-2" }, notes, ["claude-code"])).toEqual({
      reason: "not-set-up",
      detail: otherMachinesFolder("Notes"),
    });
  });

  it("says first that the machine is offline, as for any project", () => {
    expect(machineWait({ ...engine, id: "m-2", connection: "unreachable" }, notes, ["claude-code"])?.reason).toBe(
      "offline",
    );
  });
});

describe("a task that needs a machine chosen", () => {
  it("is a code task in Planned with none, that nothing holds", () => {
    const task = { status: "planned", hold: null, kind: "task", manual: false, archivedAt: null };
    expect(needsMachine(task, null)).toBe(true);
    expect(needsMachine(task, "engine")).toBe(false);
    for (const other of [
      { status: "backlog" },
      { status: "in_progress" },
      { hold: {} },
      { kind: "epic" },
      { manual: true },
      { archivedAt: "2026-01-01" },
    ]) {
      expect(needsMachine({ ...task, ...other }, null)).toBe(false);
    }
  });
});
