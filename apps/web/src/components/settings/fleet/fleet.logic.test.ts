import { machineReadiness, pushName, T3_NOT_ANSWERING, type Machine, type MachineProjectT3 } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  removeMachineText,
  asSentence,
  confirmsTrust,
  checkoutLine,
  checkoutT3Line,
  cloneUrlNote,
  defaultCloneFolder,
  setUpBlocked,
  t3Line,
} from "./fleet.logic";

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: "m1",
  instanceId: "bf549746-2379-4a1c-98c5-6cb10f70aafb",
  name: "engine",
  prefix: "E",
  prefixFixed: false,
  routes: [{ kind: "socket", deviceId: "engine-device" }],
  connection: "connected",
  error: null,
  activeRoute: 0,
  routeStates: [{ status: "active", error: null, retryAt: null }],
  version: "1.4.2",
  protocolVersion: 1,
  platform: "linux-x64",
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "gh", state: "ok", detail: null },
  ],
  runsInFlight: 0,
  agentsAtWork: 0,
  selfUpdate: true,
  t3: { state: "connected", detail: null },
  pushes: null,
  os: null,
  readiness: null,
  fixes: null,
  updatesWithApp: false,
  clonesProjects: false,
  update: null,
  versionState: "same",
  note: null,
  color: null,
  runsSail: true,
  projectsSetUp: null,
  lastSeenAt: "2026-11-15T10:00:00.000Z",
  replaces: null,
  kind: null,
  takesWork: "yes",
  shareSessions: true,
  machineSharesSessions: true,
  timeZone: null,
  createdAt: "2026-11-14T10:00:00.000Z",
  trust: "ask",
  passesOnYes: false,
  thisComputer: false,
  heldForUpdate: false,
  ...over,
});

describe("an error shown before more text", () => {
  it("ends in one full stop", () => {
    expect(asSentence("ssh engine: Connection refused")).toBe("ssh engine: Connection refused.");
    expect(asSentence("Run `ssh engine` once, then try again. ")).toBe("Run `ssh engine` once, then try again.");
  });
});

describe("the machine's T3 Code", () => {
  it("names each state in its badge, and offers to connect", () => {
    const line = (state: NonNullable<Machine["t3"]>["state"], detail: string | null = null) =>
      t3Line(machine({ t3: { state, detail } }));
    expect(line("connected")).toMatchObject({ badge: { label: "Connected", tone: "success" }, connect: true });
    expect(line("read-only")).toMatchObject({ badge: { label: "Read-only", tone: "warning" }, connect: true });
    expect(line("read-only").text).toContain("“Operate tasks”");
    // It points at T3 Code's environment for the machine, which may be only the desktop app's SSH one.
    expect(line("not-connected").text).toContain("T3 Code's environment for engine, under Settings → Sharing & access");
    expect(line("not-running")).toMatchObject({ badge: { label: "Not running" }, connect: true });
    // How to start it is in the pairing help beside it.
    expect(line("not-running").text).toBe("Start it on engine to connect it.");
    expect(line("not-running", T3_NOT_ANSWERING)).toMatchObject({
      badge: { label: "Not answering", tone: "warning" },
      text: "T3 Code is running on engine but isn't answering. Restart it there if this stays.",
      connect: true,
    });
    expect(line("error", "Token expired or revoked. Paste a new pairing link")).toMatchObject({
      badge: { label: "Connection refused", tone: "error" },
      text: "Token expired or revoked. Paste a new pairing link. Make one in T3 Code's environment for engine, under Settings → Sharing & access.",
    });
  });

  it("says nothing of it before the machine's status has been read", () => {
    expect(t3Line(machine({ t3: null, runsInFlight: null }))).toEqual({
      badge: null,
      text: "Read once the machine answers.",
      connect: false,
    });
  });

  it("isn't read until the machine is connected", () => {
    expect(t3Line(machine({ connection: "unreachable", t3: null }))).toEqual({
      badge: null,
      text: "Read once the machine is connected.",
      connect: false,
    });
  });

  it("still lets a newer runner be connected when its state is one this board doesn't know", () => {
    expect(t3Line(machine({ t3: null, versionState: "newer" }))).toMatchObject({ badge: null, connect: true });
  });

  it("asks for an update on a runner that can't report it", () => {
    expect(t3Line(machine({ t3: null }))).toMatchObject({ badge: null, connect: false });
    expect(t3Line(machine({ t3: null })).text).toContain("update it first");
  });

  it("sends a machine that is itself a board to that board's Settings", () => {
    const line = t3Line(machine({ updatesWithApp: true, clonesProjects: true }));
    expect(line.connect).toBe(false);
    expect(line.badge?.label).toBe("Connected");
    expect(line.text).toMatch(/^engine runs tasks inside .+ there, which shares its T3 Code connection/);
  });

  it("treats a Cortex's runner, which updates with its app, as any runner", () => {
    const line = t3Line(machine({ updatesWithApp: true, clonesProjects: false }));
    expect(line.text).not.toContain("shares its T3 Code connection");
    expect(line).toEqual(t3Line(machine()));
  });
});

describe("each project's push on a machine", () => {
  const push = (over: Partial<NonNullable<Machine["pushes"]>[number]> = {}) => ({
    projectId: "p1",
    title: "aboard",
    transport: "https" as const,
    host: "github.com",
    state: "ok" as const,
    detail: null,
    command: null,
    ...over,
  });
  const withGit = machine({
    logins: [
      { name: "gh", state: "ok", detail: null },
      { name: "git", state: "logged-out", detail: "No way to push." },
    ],
  });

  // The headless group's rows: logins, then each project's push.
  const headless = (m: Machine) => machineReadiness(m, undefined).groups.find((g) => g.id === "headless")!.rows;
  const names = (m: Machine) => headless(m).map((r) => r.name);

  it("stand for git once one was tried, dropping the machine-wide git check", () => {
    expect(names(withGit)).toEqual(["gh", "git push"]);
    expect(names({ ...withGit, pushes: [] })).toEqual(["gh", "git push"]);
    // Not cloned or still being checked: the machine-wide check is all there is, and still counts.
    const untried = { ...withGit, pushes: [push({ state: "not-cloned" }), push({ state: "unknown" })] };
    expect(names(untried).slice(0, 2)).toEqual(["gh", "git push"]);
    expect(names({ ...withGit, pushes: [push()] })).toEqual(["gh", "git push · aboard (https)"]);
    expect(names({ ...withGit, pushes: [push({ state: "failing" })] })).toEqual(["gh", "git push · aboard (https)"]);
  });

  it("say a first check is running rather than that it couldn't be made", () => {
    const words = (p: ReturnType<typeof push>) => headless(machine({ pushes: [p] })).at(-1)!.words;
    expect(words(push({ state: "unknown", detail: "Being checked." }))).toBe("Checking");
    expect(words(push({ state: "unknown", detail: "A dry-run push didn't finish within 20s." }))).toBe(
      "Couldn't check",
    );
    expect(words(push({ state: "failing" }))).toBe("Can't push");
  });

  it("are named by project and transport", () => {
    expect(pushName(push())).toBe("git push · aboard (https)");
    expect(pushName(push({ transport: "other" }))).toBe("git push · aboard");
    expect(pushName(push({ transport: null }))).toBe("git push · aboard");
  });
});

describe("a project's folder on a machine", () => {
  const view = { state: "ready" as const, path: "~/Projects/app", clone: null };
  it("shows the folder, or what stands in the way, with the one thing to do", () => {
    expect(checkoutLine(view)).toEqual({ text: "~/Projects/app", action: "Use another folder…" });
    expect(checkoutLine({ ...view, state: "not-set-up", path: null })).toEqual({
      text: null,
      action: "Set up…",
    });
    expect(checkoutLine({ ...view, state: "missing" })).toEqual({
      text: "~/Projects/app isn't there any more. Choose it again.",
      action: "Set up again…",
    });
    expect(checkoutLine({ ...view, state: "unknown" })).toEqual({ text: null, action: null });
  });

  it("shows a clone's progress instead, with nothing to start meanwhile", () => {
    const clone = { state: "running" as const, path: "~/app", progress: "Receiving objects:  42%", error: null };
    expect(checkoutLine({ ...view, state: "not-set-up", clone })).toEqual({
      text: "Receiving objects:  42%",
      action: null,
    });
  });

  it("offers a clone into a folder named after the repository", () => {
    expect(defaultCloneFolder("github.com/acme/app")).toBe("~/app");
  });

  it("says when pushes over a URL's transport already work, or fail, on the machine", () => {
    expect(cloneUrlNote({ transport: "ssh", pushes: true }, "engine")).toBe("pushes work from engine");
    expect(cloneUrlNote({ transport: "https", pushes: false }, "engine")).toBe("pushes fail from engine");
    expect(cloneUrlNote({ transport: "https", pushes: null }, "engine")).toBeNull();
  });
});

describe("checkoutT3Line", () => {
  const ready = { state: "ready" as const, clone: null };
  const t3 = (over: Partial<MachineProjectT3>): MachineProjectT3 => ({
    state: "in-t3",
    t3Project: null,
    via: null,
    canAdd: false,
    detail: null,
    ...over,
  });

  it("says nothing for a checkout that isn't set up or is being cloned", () => {
    expect(checkoutT3Line({ state: "not-set-up", clone: null }, undefined, "engine", false)).toBeNull();
    expect(
      checkoutT3Line(
        { state: "ready", clone: { state: "running", path: "~/app", progress: null, error: null } },
        undefined,
        "engine",
        false,
      ),
    ).toBeNull();
  });

  it("says the checkout is in T3 Code, naming another clone it was matched by", () => {
    expect(checkoutT3Line(ready, t3({ via: "folder" }), "engine", false)?.text).toBe("In T3 Code on engine.");
    const byRepo = checkoutT3Line(
      ready,
      t3({ via: "repository", t3Project: { id: "p", title: "app-main", path: "~/src/app" } }),
      "engine",
      false,
    );
    expect(byRepo?.text).toBe("In T3 Code on engine as app-main, ~/src/app: another clone of the same repository.");
    expect(byRepo?.action).toBeNull();
  });

  it("offers Add, Add again and Connect where each is the one thing to do", () => {
    expect(checkoutT3Line(ready, t3({ state: "not-in-t3", canAdd: true }), "engine", false)).toMatchObject({
      text: "Not in T3 Code on engine.",
      action: "add",
    });
    expect(checkoutT3Line(ready, t3({ state: "gone", canAdd: true }), "engine", false)?.action).toBe("add-again");
    expect(
      checkoutT3Line(ready, t3({ state: "not-connected", detail: "T3 Code isn't running on engine" }), "engine", false),
    ).toMatchObject({ text: "T3 Code isn't running on engine.", action: "connect" });
  });

  it("offers no Add over a read-only connection, and says why", () => {
    const line = checkoutT3Line(
      ready,
      t3({ state: "not-in-t3", canAdd: false, detail: "This connection can only read" }),
      "engine",
      false,
    );
    expect(line).toMatchObject({ text: "Not in T3 Code on engine. This connection can only read.", action: null });
  });

  it("shows checking and adding as under way", () => {
    expect(checkoutT3Line(ready, undefined, "engine", false)).toMatchObject({ pending: true, action: null });
    expect(checkoutT3Line(ready, t3({ state: "not-in-t3", canAdd: true }), "engine", true)).toMatchObject({
      text: "Adding it to T3 Code on engine…",
      pending: true,
      action: null,
    });
  });
});

describe("a machine's trust", () => {
  it("asks first only when raising to Full trust", () => {
    expect(confirmsTrust("ask", "full")).toBe(true);
    expect(confirmsTrust("trusted", "full")).toBe(true);
    expect(confirmsTrust("full", "full")).toBe(false);
    expect(confirmsTrust("ask", "trusted")).toBe(false);
    expect(confirmsTrust("full", "trusted")).toBe(false);
    expect(confirmsTrust("full", "ask")).toBe(false);
  });
});

describe("removeMachineText", () => {
  it("tells how to uninstall a runner of its own, which stays installed", () => {
    expect(removeMachineText(machine({ trust: "ask" }))).toMatch(/service uninstall/);
  });

  it("never offers to uninstall this computer's runner: that service runs the server, and the runner joins again", () => {
    const text = removeMachineText(machine({ trust: "self" }));
    expect(text).not.toMatch(/uninstall/);
    expect(text).toMatch(/joins again/);
    expect(removeMachineText(machine({ updatesWithApp: true }))).not.toMatch(/uninstall/);
  });
});

describe("setUpBlocked", () => {
  // The project is in the list each time: the list alone doesn't say the machine can be asked.
  const project = { projectId: "p1", state: "not-set-up" };
  const read = (blocked: string | null, error: Error | null = null) => ({
    data: { blocked, projects: [project] },
    error,
  });

  it("lets the form be used while the machine answers", () => {
    expect(setUpBlocked(read(null), machine())).toBeNull();
  });

  it("says why when reading the list again failed and the old one is still shown", () => {
    expect(setUpBlocked(read(null, new Error("Timed out")), machine())).toBe(
      "Couldn't read engine's projects. Timed out.",
    );
  });

  it("gives the server's reason when it sends the folders last known", () => {
    expect(setUpBlocked(read("engine hasn't answered yet"), machine())).toBe("engine hasn't answered yet.");
  });

  it("says a machine that lost its connection is away, whatever was read before", () => {
    expect(setUpBlocked(read(null), machine({ connection: "unreachable", error: null }))).toBe(
      "engine isn't connected.",
    );
    expect(setUpBlocked(read(null), machine({ connection: "unreachable", error: "It closed the connection" }))).toBe(
      "It closed the connection.",
    );
  });
});
