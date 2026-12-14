import { describe, expect, it } from "vitest";
import { machineWait, type WaitMachine } from "./machineWait.ts";
import { needsMachine } from "./runOn.ts";

const engine: WaitMachine = {
  name: "engine",
  version: "1.2.0",
  connection: "connected",
  logins: [{ name: "claude", state: "ok", detail: null }],
  pushes: null,
  t3: null,
  os: null,
  readiness: null,
  ssh: null,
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

  it("names what is missing, its connection first", () => {
    const out = { logins: [{ name: "claude" as const, state: "logged-out" as const, detail: null }] };
    expect(reasonOf({ connection: "unreachable", ...out, projectsSetUp: [] })).toBe("offline");
    expect(reasonOf({ connection: "connecting" })).toBe("offline");
    expect(reasonOf({ connection: "unpaired" })).toBe("offline");
    expect(reasonOf({ connection: "needs-update" })).toBe("update");
    expect(reasonOf({ runsSail: false })).toBe("update");
    expect(reasonOf({ projectsSetUp: [], ...out })).toBe("not-set-up");
    expect(reasonOf(out)).toBe("signed-out");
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
