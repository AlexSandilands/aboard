import {
  machineReadiness,
  T3_NOT_ANSWERING,
  t3OddAnswer,
  type Machine,
  type MachineProjectsView,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  CORTEX,
  cortexHome,
  countByFilter,
  foldersLine,
  isStuck,
  isThisComputer,
  machineProblems,
  machineView,
  isListTarget,
  matches,
  passedChecks,
  pickedByTarget,
  problemFix,
  signedInLine,
  standing,
  reinstalledOf,
  statusSummary,
  threadsLine,
  updateRow,
  chosenOnMap,
} from "./machines.logic";

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: "m1",
  instanceId: "bf549746-2379-4a1c-98c5-6cb10f70aafb",
  name: "Render box",
  prefix: "R",
  prefixFixed: false,
  routes: [{ kind: "socket", deviceId: "render-device" }],
  connection: "connected",
  error: null,
  activeRoute: 0,
  routeStates: [{ status: "active", error: null, retryAt: null }],
  version: "1.4.2",
  protocolVersion: 1,
  platform: "linux-x64",
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "codex", state: "ok", detail: null },
    { name: "gh", state: "ok", detail: null },
  ],
  runsInFlight: 0,
  agentsAtWork: 0,
  selfUpdate: true,
  t3: { state: "connected", detail: null },
  pushes: null,
  os: { id: "ubuntu", name: "Ubuntu 24.04", packageManager: "apt" },
  readiness: null,
  fixes: null,
  updatesWithApp: false,
  clonesProjects: false,
  update: null,
  versionState: "same",
  note: null,
  color: null,
  runsSail: true,
  projectsSetUp: ["p1"],
  lastSeenAt: "2026-11-15T10:00:00.000Z",
  replaces: null,
  kind: "desktop",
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

const IN_USE = ["claude-code", "codex"] as const;
const problemsOf = (m: Machine, hasProjects = true) => machineProblems(m, machineReadiness(m, IN_USE), hasProjects);
const summary = (m: Machine, hasProjects = true, providersOn = true, failingChecks = 0) =>
  statusSummary(m, problemsOf(m, hasProjects), {
    version: "1.5.0",
    lastSeen: "3 hours ago",
    providersInUse: IN_USE,
    hasProjects,
    providersOn,
    threadsBlocked: false,
    failingChecks,
  });
const codex = (state: "missing" | "logged-out"): Partial<Machine> => ({
  logins: [
    { name: "claude", state: "ok", detail: null },
    { name: "codex", state, detail: null },
    { name: "gh", state: "ok", detail: null },
  ],
});

describe("T3 Code threads on a ready machine", () => {
  const agents = { why: "none of its agents is connected to the board", fix: "providers" } as const;
  const t3 = { why: "its T3 Code isn't running", fix: "t3" } as const;

  it("says why they can't start there", () => {
    expect(threadsLine(agents, [])).toEqual({
      title: "T3 Code threads can't start here",
      line: "None of its agents is connected to the board.",
      fix: "providers",
    });
    expect(threadsLine(null, [])).toBeNull();
    expect(threadsLine(undefined, [])).toBeNull();
  });

  it("leaves a problem with its T3 Code to the check that has it already", () => {
    const m = machine({ t3: { state: "not-running", detail: null } });
    const problems = machineProblems(m, machineReadiness(m, ["claude-code", "t3-code"]), true);
    expect(problems.map((p) => p.id)).toContain("t3");
    expect(threadsLine(t3, problems)).toBeNull();
    expect(threadsLine(agents, problems)).not.toBeNull();
    expect(threadsLine(t3, [])).not.toBeNull();
  });

  it("isn't summed up as everything being set up", () => {
    const summed = (threadsBlocked: boolean) =>
      statusSummary(machine(), [], {
        version: "1.5.0",
        lastSeen: null,
        providersInUse: IN_USE,
        hasProjects: true,
        providersOn: true,
        threadsBlocked,
        failingChecks: 0,
      }).line;
    expect(summed(false)).toBe("Everything it needs is set up.");
    expect(summed(true)).toBe("Work can run here, but not in a T3 Code thread.");
  });
});

describe("a machine on the map and in the list", () => {
  const line = (over: Partial<Machine>) => {
    const { state, line: words } = machineView(machine(over), IN_USE, true);
    return `${state}: ${words}`;
  };

  it("says how it is in a word", () => {
    expect(line({})).toBe("ready: Ready");
    expect(line({ agentsAtWork: 1 })).toBe("working: 1 agent running");
    expect(line({ agentsAtWork: 3 })).toBe("working: 3 agents running");
    expect(line({ takesWork: "no" })).toBe("resting: No new work");
    expect(line({ takesWork: "picked" })).toBe("ready: Only picked tasks");
    // What it has still runs, and shows.
    expect(line({ takesWork: "no", agentsAtWork: 2 })).toBe("working: 2 agents running");
    expect(line({ connection: "unreachable" })).toBe("offline: Offline");
    expect(line({ connection: "connecting" })).toBe("connecting: Connecting…");
    expect(line({ connection: "revoked" })).toBe("attention: Access revoked");
    expect(line({ connection: "needs-update" })).toBe("attention: Needs an update");
    expect(line({ logins: null })).toBe("connecting: Checking…");
  });

  it("names the one thing to fix, and counts several", () => {
    expect(line(codex("missing"))).toBe("attention: Codex missing");
    expect(line(codex("logged-out"))).toBe("attention: Codex signed out");
    expect(line({ ...codex("missing"), projectsSetUp: [] })).toBe("attention: 2 things to fix");
    expect(line({ update: { state: "failed", error: "no room", targetVersion: "1.5.0" } })).toBe(
      "attention: Update failed",
    );
  });

  it("counts no agents where it can't know, and takes a server for a machine that doesn't say its kind", () => {
    expect(machineView(machine({ connection: "unreachable", agentsAtWork: 2 }), IN_USE, true).running).toBe(0);
    expect(machineView(machine({ kind: null, note: null }), IN_USE, true)).toMatchObject({ kind: "server", note: "" });
    expect(machineView(machine({ os: null }), IN_USE, true).os).toBe("Linux");
  });
});

describe("what needs fixing", () => {
  it("is each thing once: a CLI that isn't installed isn't also signed out", () => {
    const problems = problemsOf(machine(codex("missing")));
    expect(problems.map((p) => p.title)).toEqual(["Codex isn't installed"]);
    expect(problems[0]!.line).toBe("Codex agents can't start here.");
  });

  it("tells a T3 Code that doesn't answer from one that isn't running", () => {
    const t3 = (detail: string | null) => {
      const m = machine({ t3: { state: "not-running", detail } });
      return machineProblems(m, machineReadiness(m, [...IN_USE, "t3-code"]), true).map((p) => [p.title, p.line]);
    };
    expect(t3(null)).toEqual([["T3 Code isn't running", "New threads can't start here. Start it there."]]);
    expect(t3(t3OddAnswer("HTTP 500"))[0]?.[0]).toBe("T3 Code gave an unexpected answer");
    expect(t3(T3_NOT_ANSWERING)).toEqual([
      ["T3 Code isn't answering", "New threads can't start here. It is running there; restart it if this stays."],
    ]);
  });

  it("isn't tmux on Windows, which has none", () => {
    const readiness: Machine["readiness"] = [
      { id: "tmux", group: "cli", state: "missing", detail: "Windows doesn't have it.", fix: null },
    ];
    const windows = machine({
      platform: "win32-x64",
      os: { id: "windows", name: "Windows", packageManager: null },
      readiness,
    });
    expect(problemsOf(windows)).toEqual([]);
    expect(machineView(windows, IN_USE, true)).toMatchObject({ state: "ready", line: "Ready" });
    expect(machineView({ ...windows, agentsAtWork: 2 }, IN_USE, true).state).toBe("working");
    expect(problemsOf(machine({ readiness })).map((p) => p.id)).toEqual(["tmux"]);
  });

  it("leaves out a provider nobody uses", () => {
    const m = machine(codex("missing"));
    expect(machineProblems(m, machineReadiness(m, ["claude-code"]), true)).toEqual([]);
  });

  it("asks for project folders only where there are projects, and it said it has none", () => {
    expect(problemsOf(machine({ projectsSetUp: [] })).map((p) => p.id)).toEqual(["folders"]);
    expect(problemsOf(machine({ projectsSetUp: [] }), false)).toEqual([]);
    expect(problemsOf(machine({ projectsSetUp: null }))).toEqual([]);
  });

  it("is nothing on a machine that isn't connected", () => {
    expect(problemsOf(machine({ ...codex("missing"), connection: "unreachable" }))).toEqual([]);
  });

  it("offers the way to set each right", () => {
    const signedOut = machine(codex("logged-out"));
    expect(problemFix(problemsOf(signedOut)[0]!, signedOut, [])).toMatchObject({ kind: "command" });
    const folders = machine({ projectsSetUp: [] });
    expect(problemFix(problemsOf(folders)[0]!, folders, [])).toEqual({ kind: "set-up-projects" });
  });

  it("knows when nothing can run there until then", () => {
    expect(isStuck(machine({ projectsSetUp: [] }), IN_USE, true)).toBe(true);
    expect(isStuck(machine(codex("logged-out")), IN_USE, true)).toBe(false);
  });
});

describe("the status card's first row", () => {
  it("says what is wrong, and whether the rest works", () => {
    expect(summary(machine())).toEqual({
      title: "Ready for work",
      line: "Everything it needs is set up.",
      action: "checks",
    });
    expect(summary(machine({ agentsAtWork: 2 })).title).toBe("2 agents running");
    expect(summary(machine(codex("missing")))).toMatchObject({
      title: "1 thing to fix",
      line: "Everything else works here.",
    });
    expect(summary(machine({ projectsSetUp: [] })).line).toBe("Nothing can run here until then.");
    expect(summary(machine(), true, false).title).toBe("Nothing to run yet");
  });

  it("doesn't call everything set up while its projects' own checks fail", () => {
    expect(summary(machine(), true, true, 1).line).toBe("1 project check fails here: see Projects, below.");
    expect(summary(machine({ agentsAtWork: 1 }), true, true, 2).line).toBe(
      "2 project checks fail here: see Projects, below.",
    );
  });

  it("says why a machine can't be reached, when that is known", () => {
    expect(summary(machine({ connection: "unreachable", error: "Another machine answers there" })).line).toBe(
      "Last seen 3 hours ago. Another machine answers there. It connects again by itself once it's on and online.",
    );
  });

  it("takes a machine that is away to restart for its update as updating, for a while", () => {
    const away = (minutes: number) =>
      machine({
        connection: "unreachable",
        update: { state: "restarting", error: null, targetVersion: "1.5.0" },
        lastSeenAt: new Date(Date.now() - minutes * 60_000).toISOString(),
      });
    expect(summary(away(1))).toMatchObject({ title: "Updating to 1.5.0…", action: "none" });
    expect(standing(away(1), [])).toEqual({ state: "connecting", line: "Updating…" });
    expect(summary(away(10)).title).toBe("Offline");
    expect(standing(away(10), []).state).toBe("offline");
  });

  it("says what to do about one that isn't connected", () => {
    expect(summary(machine({ connection: "unreachable" }))).toEqual({
      title: "Offline",
      line: "Last seen 3 hours ago. It connects again by itself once it's on and online.",
      action: "try",
    });
    expect(summary(machine({ connection: "revoked" })).action).toBe("add");
    expect(summary(machine({ connection: "connecting" })).action).toBe("none");
  });

  it("offers the update a machine that is too old can make itself, and says how otherwise", () => {
    const old = { connection: "needs-update", versionState: "older" } as const;
    expect(summary(machine(old))).toMatchObject({ title: "Too old to work with Cortex", action: "update" });
    expect(summary(machine({ ...old, updatesWithApp: true }))).toMatchObject({ action: "none" });
    expect(summary(machine({ ...old, updatesWithApp: true })).line).toContain("part of the app there");
    expect(summary(machine({ ...old, selfUpdate: false })).line).toContain("Run the install command");
    expect(summary(machine({ ...old, versionState: "newer" })).title).toBe("Newer than Cortex");
  });

  it("says a machine only takes the tasks you pick it for", () => {
    expect(summary(machine({ takesWork: "picked" })).title).toBe("Ready for tasks you pick it for");
  });

  it("says a machine switched off finishes what it has", () => {
    expect(summary(machine({ takesWork: "no" }))).toMatchObject({ title: "Not taking new work" });
    expect(summary(machine({ takesWork: "no", agentsAtWork: 1 })).line).toBe(
      "1 agent still running. It finishes what it has.",
    );
  });
});

describe("the row about its version", () => {
  const row = (over: Partial<Machine>) => updateRow(machine(over), "1.5.0", []);
  const update = (state: NonNullable<Machine["update"]>["state"], error: string | null = null) => ({
    state,
    error,
    targetVersion: "1.5.0",
  });

  it("is there only while there is something to say", () => {
    expect(row({})).toBeNull();
    expect(row({ update: update("restarting") })).toBeNull();
    expect(row({ versionState: "older", connection: "unreachable" })).toBeNull();
  });

  it("offers the update, now where it waits for agents, and again where it failed", () => {
    expect(row({ versionState: "older" })).toMatchObject({
      state: "available",
      line: "1.4.2 → 1.5.0. It restarts by itself.",
      action: { label: "Update", now: false },
    });
    expect(row({ update: update("waiting"), runsInFlight: 2 })).toMatchObject({
      line: "1.4.2 → 1.5.0, once its 2 agents finish. Updating now stops them.",
      action: { label: "Update now", now: true },
    });
    expect(row({ update: update("failed", "no room left") })).toMatchObject({
      state: "failed",
      action: { label: "Try again", now: false },
    });
    expect(row({ versionState: "older", updatesWithApp: true })?.action).toBeNull();
    expect(row({ versionState: "newer" })).toMatchObject({ state: "ahead", action: null });
  });

  it("shows a failed or waiting update of a machine too old to work with Cortex, with one button for it", () => {
    const old = { connection: "needs-update", versionState: "older" } as const;
    expect(row(old)).toBeNull();
    expect(row({ ...old, update: update("downloading") })).toBeNull();
    const failed = { ...old, update: update("failed", "no room left") };
    expect(row(failed)).toMatchObject({
      state: "failed",
      line: "Still on 1.4.2. no room left.",
      action: { label: "Try again", now: false },
    });
    const waiting = { ...old, update: update("waiting"), runsInFlight: 1 };
    expect(row(waiting)).toMatchObject({ state: "waiting", action: { label: "Update now", now: true } });
    for (const over of [failed, waiting]) expect(summary(machine(over)).action).toBe("none");
  });

  it("agrees with the line under the name when an update failed", () => {
    const failed = machine({ update: update("failed") });
    expect(standing(failed, []).state).toBe("attention");
    expect(summary(failed).title).toBe("1 thing to fix");
  });
});

describe("a machine that may be a new install of another", () => {
  const old = machine({ id: "m0", name: "engine", connection: "connected" });
  const fresh = (refusal: string | null) =>
    machine({ id: "m2", name: "engine 2", replaces: { id: "m0", name: "engine", refusal } });

  it("isn't asked about while both are in contact: they are two computers", () => {
    const m = fresh("engine was still in contact.");
    expect(reinstalledOf(m, [old, m])).toBeNull();
    expect(reinstalledOf(m, [{ ...old, connection: "unreachable" }, m])).toEqual(m.replaces);
  });

  it("is asked about once the old one is gone, and not while it is away itself", () => {
    const m = fresh(null);
    expect(reinstalledOf(m, [{ ...old, connection: "unreachable" }, m])).toEqual(m.replaces);
    expect(reinstalledOf({ ...m, connection: "unreachable" }, [old, m])).toBeNull();
    expect(reinstalledOf(machine(), [])).toBeNull();
  });
});

describe("what passed, and what is on it", () => {
  it("lists a signed-in provider once", () => {
    const names = passedChecks(machineReadiness(machine(), IN_USE)).map((check) => `${check.name}: ${check.words}`);
    expect(names).toContain("Claude Code: Signed in");
    expect(names).toContain("GitHub: Signed in");
    expect(new Set(names).size).toBe(names.length);
  });

  it("names the providers in use that are signed in", () => {
    expect(signedInLine(machine(), IN_USE)).toBe("Claude Code and Codex signed in");
    expect(signedInLine(machine(), ["codex"])).toBe("Codex signed in");
    expect(signedInLine(machine({ logins: [] }), IN_USE)).toBe("None signed in");
    expect(signedInLine(machine({ logins: null }), IN_USE)).toBe("Not known yet");
  });

  it("counts its projects' folders, with the checks failing in them", () => {
    const view = (states: string[], blocked: string | null = null) =>
      ({ blocked, projects: states.map((state) => ({ state })) }) as unknown as MachineProjectsView;
    expect(foldersLine(view(["ready", "ready", "not-set-up"]), 0)).toBe("2 of 3 set up");
    expect(foldersLine(view(["ready"]), 1)).toBe("1 of 1 set up · 1 check failing");
    expect(foldersLine(view(["missing"]), 0)).toBe("None set up");
    expect(foldersLine(view(["ready"], "It isn't connected."), 0)).toBe("");
    expect(foldersLine(undefined, 0)).toBe("");
  });
});

describe("search and filters", () => {
  const views = [
    machineView(machine({ id: "a", name: "Studio desktop", agentsAtWork: 2 }), IN_USE, true),
    machineView(machine({ id: "b", name: "Render box", note: "Big GPU", ...codex("missing") }), IN_USE, true),
    machineView(machine({ id: "c", name: "Old laptop", connection: "unreachable" }), IN_USE, true),
    // At work with something wrong: under both.
    machineView(machine({ id: "d", name: "Tower", agentsAtWork: 1, ...codex("missing") }), IN_USE, true),
  ];
  const found = (query: string, filter: Parameters<typeof matches>[2] = "all") =>
    views.filter((m) => matches(m, query, filter)).map((m) => m.id);

  it("reads the name, the note and the system, whatever the case", () => {
    expect(found("RENDER")).toEqual(["b"]);
    expect(found("gpu")).toEqual(["b"]);
    expect(found(" ubuntu ")).toEqual(["a", "b", "c", "d"]);
    expect(found("")).toHaveLength(4);
    expect(found("nothing like it")).toEqual([]);
  });

  it("filters by how a machine is, together with the search", () => {
    expect(found("", "working")).toEqual(["a", "d"]);
    expect(found("", "attention")).toEqual(["b", "d"]);
    expect(found("", "offline")).toEqual(["c"]);
    expect(found("tower", "attention")).toEqual(["d"]);
    expect(countByFilter(views)).toEqual({ all: 4, working: 2, attention: 2, offline: 1 });
  });
});

describe("where Cortex runs", () => {
  it("is this computer, another one or the cloud, and isn't guessed", () => {
    expect(cortexHome("cloud", undefined)).toEqual({ icon: "cloud", line: "Running in the cloud" });
    expect(cortexHome("computer", true).line).toBe("Running on this computer");
    expect(cortexHome("computer", false).line).toBe("Running on another computer");
    expect(cortexHome("computer", undefined).line).toBe("");
  });

  it("knows the machine this window is on", () => {
    const own = machine({ instanceId: "mine" });
    expect(isThisComputer(own, { local: false, instanceId: "mine" })).toBe(true);
    expect(isThisComputer(own, { local: true, instanceId: null })).toBe(false);
    // Cortex's own runner is here only where Cortex is.
    expect(isThisComputer(machine({ thisComputer: true }), { local: true, instanceId: null })).toBe(true);
    expect(isThisComputer(machine({ thisComputer: true }), { local: false, instanceId: null })).toBe(false);
  });
});

describe("a link to a part of the page", () => {
  it("picks the machine it names, at any of its settings", () => {
    expect(pickedByTarget("server.fleet.machine.m2")).toBe("m2");
    expect(pickedByTarget("server.fleet.machine.m2.t3")).toBe("m2");
  });

  it("picks Cortex for its own settings, and nothing for the page", () => {
    expect(pickedByTarget("server.moves")).toBe(CORTEX);
    expect(pickedByTarget("server.moves.move")).toBe(CORTEX);
    expect(pickedByTarget("server.updates")).toBe(CORTEX);
    expect(pickedByTarget("board.time-zone.zone")).toBe(CORTEX);
    expect(pickedByTarget("server.fleet")).toBeNull();
    expect(pickedByTarget("server.fleet.add")).toBeNull();
  });

  it("shows the list for Add machine and the page, not for one machine or the line above it", () => {
    expect(["server.fleet", "server.fleet.add"].every(isListTarget)).toBe(true);
    expect(isListTarget("server.fleet.machine.m2")).toBe(false);
    expect(isListTarget("server.fleet.this-computer")).toBe(false);
    expect(isListTarget("server.moves")).toBe(false);
  });
});

describe("chosenOnMap", () => {
  it("is another only when a search or filter that takes machines off the map changes", () => {
    const all = chosenOnMap({ query: "", filter: "all", only: true });
    expect(chosenOnMap({ query: "nuc", filter: "working", only: false })).toBe(all);
    expect(chosenOnMap({ query: "", filter: "working", only: true })).not.toBe(all);
    expect(chosenOnMap({ query: " NUC ", filter: "all", only: true })).toBe(
      chosenOnMap({ query: "nuc", filter: "all", only: true }),
    );
  });
});
