import type { Machine, TaskHold } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canChooseRunOn,
  heldLabel,
  launchElsewhere,
  stripShowsMachine,
  machineNumberParts,
  placementOf,
  placementTitle,
  pendingCloneOutcome,
  runOnGroups,
  runOnOptions,
  type CheckoutOf,
  type Placement,
} from "./runOn.logic";

const machine = (id: string, connection: Machine["connection"] = "connected") => ({
  id,
  name: id,
  prefix: id.slice(0, 1).toUpperCase(),
  connection,
  lastSeenAt: null,
});
const engine = machine("engine");
const studio = machine("studio", "unreachable");
const machines = [engine, studio];
const project = { workspaceRoot: "/work/app", runOn: null };
const task = (patch: Partial<Parameters<typeof placementOf>[0]> = {}) => ({
  kind: "task" as const,
  manual: false,
  archivedAt: null,
  status: "planned" as const,
  runOn: null,
  hold: null,
  ...patch,
});
const hold = (waiting: number, machineId = "engine"): TaskHold => ({
  machineId,
  machineName: machineId,
  since: "2026-11-15T10:00:00.000Z",
  waiting,
});

describe("placementOf", () => {
  it("is here unless the task, then its project, names a machine", () => {
    expect(placementOf(task(), project, machines)).toEqual({ state: "here" });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
    });
    expect(placementOf(task(), { ...project, runOn: "engine" }, machines)).toEqual({ state: "will", machine: engine });
    expect(placementOf(task({ runOn: "here" }), { ...project, runOn: "engine" }, machines)).toEqual({ state: "here" });
  });

  it("stays here once the task started here, whatever it was set to", () => {
    expect(placementOf(task({ status: "in_progress", runOn: "engine" }), project, machines)).toEqual({ state: "here" });
  });

  it("says which machine holds the task, with its waiting edits and whether it can be reached", () => {
    expect(placementOf(task({ status: "in_progress", hold: hold(2) }), project, machines)).toMatchObject({
      state: "held",
      machineName: "engine",
      waiting: 2,
      offline: false,
    });
    expect(placementOf(task({ hold: hold(0, "studio") }), project, machines)).toMatchObject({ offline: true });
  });
});

describe("the chip's words", () => {
  const held = (waiting: number, offline = false) =>
    ({
      state: "held",
      machineId: "engine",
      machineName: "engine",
      machine: engine,
      waiting,
      offline,
    }) as Extract<Placement, { state: "held" }>;

  it("says where the task is, how many edits wait, and that a machine is offline", () => {
    expect(heldLabel(held(0))).toBe("On engine");
    expect(heldLabel(held(2))).toBe("On engine · 2 waiting");
    expect(heldLabel(held(2, true))).toBe("engine · offline");
  });

  it("explains the waiting edits in the hover", () => {
    expect(placementTitle(held(1))).toContain("1 change made here is waiting for it");
    expect(placementTitle(held(3))).toContain("3 changes made here are waiting for it");
    expect(placementTitle({ state: "here" })).toBeNull();
  });
});

describe("choosing the machine", () => {
  it("is offered for a code task that hasn't started, in a project with a folder, once a machine is connected", () => {
    expect(canChooseRunOn(task(), project, machines)).toBe(true);
    expect(canChooseRunOn(task(), project, [])).toBe(false);
    expect(canChooseRunOn(task(), { workspaceRoot: null, runOn: null }, machines)).toBe(false);
    expect(canChooseRunOn(task({ kind: "epic" }), project, machines)).toBe(false);
    expect(canChooseRunOn(task({ manual: true }), project, machines)).toBe(false);
    expect(canChooseRunOn(task({ status: "review" }), project, machines)).toBe(false);
    // A machine that has to be paired again or updated first can't take it.
    expect(canChooseRunOn(task(), project, [machine("old", "needs-update"), machine("gone", "unpaired")])).toBe(false);
    expect(canChooseRunOn(task(), project, [studio])).toBe(true);
  });

  it("lists the project's default, this machine, then each machine, off where it can't be reached", () => {
    expect(runOnOptions({ ...project, runOn: "engine" }, machines)).toMatchObject([
      {
        value: null,
        label: "Project default",
        detail: "engine",
        disabled: false,
      },
      { value: "here", label: "This machine", disabled: false },
      { value: "engine", detail: "Connected", disabled: false },
      { value: "studio", detail: "Can't be reached", disabled: true },
    ]);
  });
});

describe("runOnOptions with each machine's checkout", () => {
  const box = machine("box");
  const nas = machine("nas", "unreachable");
  const all = [engine, machine("studio"), box, nas];
  const checkouts: CheckoutOf = (id) =>
    ({
      engine: { state: "ready", path: "~/code/app" },
      studio: { state: "not-set-up", path: null },
      nas: { state: "ready", path: "~/src/app" },
    })[id] as ReturnType<CheckoutOf>;

  it("shows the folder where the project is set up, and Set up where it isn't", () => {
    expect(runOnOptions(project, all, checkouts).slice(2)).toMatchObject([
      { value: "engine", detail: "~/code/app", group: "ready", needsSetUp: false, disabled: false },
      { value: "studio", detail: "Not set up · Set up…", group: "set-up", needsSetUp: true, disabled: false },
      // An older runner, or one not heard from yet, can't say: it can be chosen as it is.
      { value: "box", detail: "Connected", group: "ready", needsSetUp: false, state: { state: "unknown" } },
      { value: "nas", detail: "Can't be reached", group: "offline", needsSetUp: false, disabled: true },
    ]);
  });

  it("holds a machine back while its projects are still being read", () => {
    const [, , option] = runOnOptions(
      project,
      [engine],
      () => undefined,
      (id) => id === "engine",
    );
    expect(option).toMatchObject({ detail: "Checking…", disabled: true, needsSetUp: false });
    // Once read, an older runner that can't say is a choice like any other.
    const [, , known] = runOnOptions(
      project,
      [engine],
      () => undefined,
      () => false,
    );
    expect(known).toMatchObject({ detail: "Connected", disabled: false });
  });

  it("asks for Set up again when the chosen folder is gone", () => {
    const [, , option] = runOnOptions(project, [engine], () => ({ state: "missing", path: "~/old/app" }));
    expect(option).toMatchObject({
      detail: "~/old/app isn't there any more · Set up…",
      group: "set-up",
      needsSetUp: true,
      state: { state: "not-set-up", folder: "~/old/app" },
    });
  });

  it("groups the machines under Ready, Needs setting up and Can't be reached, leaving out empty groups", () => {
    const groups = runOnGroups(runOnOptions(project, all, checkouts));
    expect(groups.map((g) => [g.label, g.options.map((o) => o.value)])).toEqual([
      [null, [null, "here"]],
      ["Ready", ["engine", "box"]],
      ["Needs setting up", ["studio"]],
      ["Can't be reached", ["nas"]],
    ]);
    expect(runOnGroups(runOnOptions(project, [engine], checkouts)).map((g) => g.label)).toEqual([null, "Ready"]);
  });
});

describe("machineNumberParts", () => {
  const will = { state: "will", machine: engine } as const;
  const heldBy = (machineId: string) =>
    ({
      state: "held",
      machineId,
      machineName: machineId,
      machine: machines.find((m) => m.id === machineId),
      waiting: 0,
      offline: false,
    }) as const;

  it("puts the machine's letter before the board's number", () => {
    expect(machineNumberParts({ number: 182, numberPrefix: "" }, will)).toEqual({ letter: "E", rest: "182" });
  });

  it("keeps a machine-made number whole, without the same letter twice", () => {
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("engine"))).toEqual({ letter: "", rest: "#E7" });
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("studio"))).toEqual({
      letter: "S",
      rest: "#E7",
    });
  });
});

describe("launchElsewhere", () => {
  const will = { state: "will", machine: engine } as const;
  const held = {
    state: "held",
    machineId: "engine",
    machineName: "engine",
    machine: engine,
    waiting: 0,
    offline: false,
  } as const;

  it("lets a planning thread run here for a task that will start on a machine, with a warning that it runs here", () => {
    const { blocker, status } = launchElsewhere(will, true);
    expect(blocker).toBeNull();
    expect(status).toEqual({
      level: "warning",
      headline: "This runs on this machine.",
      detail: "engine is where the task starts when Autopilot starts it.",
    });
  });

  it("blocks starting the work here for a task that will start on a machine, and shows why as an error", () => {
    const { blocker, status } = launchElsewhere(will, false);
    expect(blocker).toContain("This task runs on engine");
    expect(status?.level).toBe("error");
    expect(blocker).toBe(`${status?.headline} ${status?.detail}`);
  });

  it("says nothing for a task a machine holds: its thread or session runs there", () => {
    expect(launchElsewhere(held, false)).toEqual({ blocker: null, status: null });
    expect(launchElsewhere(held, true)).toEqual({ blocker: null, status: null });
  });

  it("says nothing for a task that runs here", () => {
    expect(launchElsewhere({ state: "here" }, false)).toEqual({ blocker: null, status: null });
    expect(launchElsewhere({ state: "here" }, true)).toEqual({ blocker: null, status: null });
  });
});

describe("stripShowsMachine", () => {
  it("shows the machine while the task can be pointed elsewhere, or once a machine holds it", () => {
    expect(stripShowsMachine({ state: "here" }, true)).toBe(true);
    expect(stripShowsMachine({ state: "here" }, false)).toBe(false);
    const held = {
      state: "held",
      machineId: "e",
      machineName: "engine",
      machine: undefined,
      waiting: 0,
      offline: false,
    } as const;
    expect(stripShowsMachine(held, false)).toBe(true);
  });
});

describe("pendingCloneOutcome", () => {
  const clone = (state: "running" | "failed") => ({ state, path: "~/app", progress: null, error: null });
  const notSetUp = { state: "not-set-up" as const, clone: null };

  it("waits for the view, and while the clone runs", () => {
    expect(pendingCloneOutcome(undefined, false)).toBe("wait");
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("running") }, true)).toBe("wait");
  });

  it("saves once the folder is ready and the clone has gone", () => {
    expect(pendingCloneOutcome({ state: "ready", clone: null }, true)).toBe("save");
    // A clone so quick the watch never saw it running.
    expect(pendingCloneOutcome({ state: "ready", clone: null }, false)).toBe("save");
  });

  it("drops the choice once the clone it watched failed or was cancelled", () => {
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, true)).toBe("drop");
    expect(pendingCloneOutcome(notSetUp, true)).toBe("drop");
  });

  it("drops a clone that failed before it was ever seen running, once the view is read after it started", () => {
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, true)).toBe("drop");
  });

  it("ignores what the view showed before this clone started", () => {
    // An earlier try's failure, kept until dismissed, and the view from before the new clone began.
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, false)).toBe("wait");
    expect(pendingCloneOutcome(notSetUp, false)).toBe("wait");
  });
});
