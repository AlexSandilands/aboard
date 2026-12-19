import { machineReadiness, pushName, type Machine, type MachineProjectT3 } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  resetLimitsLabel,
  removeMachineText,
  TRUST_LEVELS,
  asSentence,
  confirmsTrust,
  trustBadge,
  trustLine,
  groupNeeds,
  checkoutLine,
  checkoutT3Line,
  cloneUrlNote,
  defaultCloneFolder,
  machineSummary,
  projectsForVerdict,
  readinessVerdict,
  t3Line,
  versionLine,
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
  runsSail: true,
  projectsSetUp: null,
  lastSeenAt: "2026-11-15T10:00:00.000Z",
  replaces: null,
  worksHere: true,
  shareSessions: true,
  machineSharesSessions: true,
  boards: null,
  timeZone: null,
  createdAt: "2026-11-14T10:00:00.000Z",
  trust: "ask",
  thisComputer: false,
  ...over,
});

describe("a machine's row", () => {
  it("is one quiet line while nothing is wrong", () => {
    expect(machineSummary(machine({ runsInFlight: 2 }))).toEqual({
      tone: "success",
      text: "Connected · 2 runs",
      badges: [],
      attention: false,
    });
  });

  it("names what is missing and opens by itself", () => {
    const summary = machineSummary(
      machine({
        logins: [
          { name: "claude", state: "ok", detail: null },
          { name: "codex", state: "missing", detail: null },
          { name: "gh", state: "logged-out", detail: null },
          // A check that didn't finish isn't a missing login.
          { name: "git", state: "unknown", detail: null },
        ],
      }),
    );
    expect(summary.badges).toEqual([{ tone: "warning", label: "2 logins missing" }]);
    expect(summary.attention).toBe(true);
  });

  it("says how it stands when it isn't connected", () => {
    const of = (connection: Machine["connection"]) => machineSummary(machine({ connection, activeRoute: null }));
    expect(of("unreachable")).toMatchObject({ tone: "danger", text: "Can't be reached", attention: true });
    expect(of("needs-update")).toMatchObject({ tone: "warning", text: "Needs updating", attention: true });
    expect(of("revoked")).toMatchObject({ tone: "warning", text: "Credential revoked", attention: true });
    expect(of("connecting")).toMatchObject({ tone: "muted", text: "Connecting", attention: false });
  });

  it("badges an update, and opens only for one that failed", () => {
    const of = (state: NonNullable<Machine["update"]>["state"]) =>
      machineSummary(machine({ update: { state, targetVersion: "1.4.3", error: null } }));
    expect(of("waiting")).toMatchObject({ badges: [{ tone: "info", label: "Update waiting" }], attention: false });
    expect(of("downloading").badges).toEqual([{ tone: "info", label: "Updating" }]);
    expect(of("failed")).toMatchObject({ badges: [{ tone: "error", label: "Update failed" }], attention: true });
  });
});

describe("the version line", () => {
  const update = (state: NonNullable<Machine["update"]>["state"], error: string | null = null) => ({
    state,
    targetVersion: "1.5.0",
    error,
  });

  it("says the machine follows the board when they match", () => {
    expect(versionLine(machine(), "1.4.2")).toEqual({
      badge: null,
      text: "1.4.2, the same as this board. Updates follow the board by themselves.",
      action: null,
    });
  });

  it("offers to skip the wait while runs hold an update back", () => {
    const line = versionLine(machine({ update: update("waiting"), runsInFlight: 1, versionState: "older" }), "1.5.0");
    expect(line.text).toBe("1.4.2 → 1.5.0 once its 1 run finishes.");
    expect(line.action).toEqual({ label: "Update now", now: true, hint: "Ends the runs in flight." });
    expect(
      versionLine(machine({ update: update("waiting"), runsInFlight: 3, versionState: "older" }), "1.5.0").text,
    ).toBe("1.4.2 → 1.5.0 once its 3 runs finish.");
  });

  it("gives the reason an update failed and a way to try again", () => {
    const line = versionLine(machine({ update: update("failed", "The download doesn't match its checksum") }), "1.5.0");
    expect(line.text).toBe("Still on 1.4.2. The download doesn't match its checksum");
    expect(line.action).toMatchObject({ label: "Try again", now: false });
  });

  it("never offers to move a newer machine back, or to update one that can't update itself", () => {
    expect(versionLine(machine({ version: "1.6.0", versionState: "newer" }), "1.5.0")).toMatchObject({
      badge: { label: "Newer than this board" },
      action: null,
    });
    const byHand = versionLine(machine({ versionState: "older", selfUpdate: false }), "1.5.0");
    expect(byHand.action).toBeNull();
    expect(byHand.text).toContain("install command");
    expect(versionLine(machine({ versionState: "older" }), "1.5.0").action).toMatchObject({ label: "Update" });
  });

  it("sends the user to the app for a machine that runs tasks inside it", () => {
    const behind = versionLine(machine({ versionState: "older", updatesWithApp: true }), "1.5.0");
    expect(behind.action).toBeNull();
    expect(behind.text).toContain("update");
    expect(behind.text).toContain("on engine");
    expect(versionLine(machine({ updatesWithApp: true }), "1.4.2").text).toContain("updates with it");
  });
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
    expect(line("not-connected").text).toContain("T3 Code's environment for engine, under Settings → Connections");
    expect(line("not-running")).toMatchObject({ badge: { label: "Not running" }, connect: true });
    // How to start it is in the pairing help beside it.
    expect(line("not-running").text).toBe("Start it on engine to connect it.");
    expect(line("error", "Token expired or revoked. Paste a new pairing link")).toMatchObject({
      badge: { label: "Connection refused", tone: "error" },
      text: "Token expired or revoked. Paste a new pairing link. Make one in T3 Code's environment for engine, under Settings → Connections.",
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
    expect(machineSummary(untried).badges).toEqual([{ tone: "warning", label: "1 login missing" }]);
    expect(names({ ...withGit, pushes: [push()] })).toEqual(["gh", "git push · aboard (https)"]);
    expect(names({ ...withGit, pushes: [push({ state: "failing" })] })).toEqual(["gh", "git push · aboard (https)"]);
    expect(machineSummary({ ...withGit, pushes: [push()] })).toMatchObject({ badges: [], attention: false });
  });

  it("count a failing one on the closed row and open it, but not one being checked or not cloned", () => {
    const summary = machineSummary(machine({ pushes: [push({ state: "failing" }), push({ projectId: "p2" })] }));
    expect(summary.badges).toEqual([{ tone: "warning", label: "Can't push 1 project" }]);
    expect(summary.attention).toBe(true);
    const quiet = machineSummary(machine({ pushes: [push({ state: "unknown" }), push({ state: "not-cloned" })] }));
    expect(quiet).toMatchObject({ badges: [], attention: false });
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

describe("what the card says of each kind of work", () => {
  const noTmux = machine({
    readiness: [{ id: "tmux", group: "cli", state: "missing", detail: null, fix: null }],
  });
  const cli = (m: Machine) => machineReadiness(m, ["claude-code"]).groups.find((g) => g.id === "cli")!;

  it("name what stands in the way, or what the group unlocks when it is ready", () => {
    expect(groupNeeds(cli(noTmux))).toBe("tmux missing");
    const headless = machineReadiness(noTmux, ["claude-code"]).groups[0]!;
    expect(groupNeeds(headless)).toBe("Sail and automations");
    // An older runner: nothing to blame, nothing known.
    expect(groupNeeds(cli(machine()))).toBe("Can't tell yet");
  });

  it("badge a machine that can't open CLI sessions on its closed row", () => {
    expect(machineSummary(noTmux, ["claude-code"]).badges).toContainEqual({ tone: "error", label: "No CLI sessions" });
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
  it("names Trusted and Full trust in the open row, and nothing for Ask", () => {
    // U10: the closed row is the name and its dot; trust is said once the row is open.
    expect(machineSummary(machine({ trust: "trusted" })).badges).toEqual([]);
    expect(trustBadge("ask")).toBeNull();
    expect(trustBadge("trusted")).toEqual({ tone: "info", label: "Trusted" });
    expect(trustBadge("full")).toEqual({ tone: "info", label: "Full trust" });
    expect(trustBadge("self")).toEqual({ tone: "info", label: "Always trusted" });
  });

  it("offers the three levels in order, each with its line", () => {
    expect(TRUST_LEVELS.map((level) => level.label)).toEqual(["Ask", "Trusted", "Full trust"]);
    expect(trustLine("trusted")).toContain("move it to Planned");
    expect(trustLine("full")).toBe(
      "Its agents' tasks are approved. Sail starts them only when they're flagged, which agents do only when told to.",
    );
    expect(trustLine("self")).toMatch(/^Always trusted: this computer/);
  });

  it("asks first only when raising to Full trust", () => {
    expect(confirmsTrust("ask", "full")).toBe(true);
    expect(confirmsTrust("trusted", "full")).toBe(true);
    expect(confirmsTrust("full", "full")).toBe(false);
    expect(confirmsTrust("ask", "trusted")).toBe(false);
    expect(confirmsTrust("full", "trusted")).toBe(false);
    expect(confirmsTrust("full", "ask")).toBe(false);
  });
});

describe("readinessVerdict", () => {
  const ready = { groups: [{ state: "ready", title: "Headless runs" }] } as never;
  const verdict = (over: Partial<Parameters<typeof readinessVerdict>[0]>) =>
    readinessVerdict({ view: ready, needs: 0, providersOn: 1, projects: [], ...over }).text;

  // "Ready" while every provider was off, and "Everything is in place" while every project needed a folder.
  it("isn't ready while no provider is on", () => {
    expect(verdict({ providersOn: 0 })).toBe("No provider is on, so nothing runs here.");
  });

  it("isn't ready while no project has a folder there", () => {
    expect(verdict({ projects: [{ state: "not-set-up" }, { state: "missing" }] })).toBe(
      "No project has a folder here yet.",
    );
    expect(verdict({ projects: [{ state: "not-set-up" }, { state: "ready" }] })).toBe("Ready for Headless runs.");
  });

  it("isn't ready while its projects can't be read, or none of their folders is known yet", () => {
    expect(verdict({ projects: null })).toBe("Its projects couldn't be read.");
    expect(verdict({ projects: [{ state: "unknown" }] })).toBe("Its projects' folders aren't known yet.");
    expect(verdict({ projects: [{ state: "unknown" }, { state: "ready" }] })).toBe("Ready for Headless runs.");
  });

  it("counts what needs the user first", () => {
    expect(verdict({ needs: 2 })).toBe("2 things to fix.");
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

describe("resetLimitsLabel", () => {
  const board = (id: string, name: string, isDefault: boolean) => ({ id, name, isDefault });
  it("names the default board, whose limits a reset takes, from a page on another board", () => {
    // The page is on Personal, capped; Main, the default, isn't. The reset is Main's, for every board.
    const list = { current: "personal", boards: [board("main", "Main", true), board("personal", "Personal", false)] };
    expect(resetLimitsLabel(list, true)).toBe("Use Main's limits for every board");
  });

  it("says the default board when its name isn't known, and drops every board with one", () => {
    expect(resetLimitsLabel(undefined, true)).toBe("Use the default board's limits for every board");
    expect(resetLimitsLabel({ current: "main", boards: [board("main", "Main", true)] }, false)).toBe(
      "Use Main's limits",
    );
  });
});

describe("projectsForVerdict", () => {
  const ready = [{ state: "ready" as const }];
  it("lets a failed refresh win over the list it last read, so the verdict doesn't stay Ready", () => {
    expect(projectsForVerdict({ data: { projects: ready }, error: new Error("offline") })).toBeNull();
    expect(projectsForVerdict({ data: undefined, error: new Error("offline") })).toBeNull();
  });
  it("uses the list once read, and counts one still on its way as unknown, not as none", () => {
    expect(projectsForVerdict({ data: { projects: ready }, error: null })).toBe(ready);
    expect(projectsForVerdict({ data: undefined, error: null })).toEqual([{ state: "unknown" }]);
  });
});
