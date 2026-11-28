import type { Machine, TaskHold } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canChooseRunOn,
  heldLabel,
  launchElsewhere,
  machineT3Blocker,
  stripShowsMachine,
  machineNumberParts,
  placementOf,
  placementTitle,
  ranLabel,
  runOnOptions,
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

describe("where a task back from its machine ran", () => {
  const ranOn = { machineId: "engine", machineName: "Engine (old name)", prefix: "E" };

  it("keeps the machine as history once nothing holds the task, with its current name", () => {
    const placement = placementOf(task({ status: "done", ranOn }), project, machines);
    expect(placement).toEqual({ state: "ran", machineName: "engine", prefix: "E" });
    expect(ranLabel(placement as Extract<Placement, { state: "ran" }>)).toBe("Ran on engine");
    expect(placementTitle(placement)).toBe("Ran on engine. It's back on this board now.");
    expect(machineNumberParts({ number: 198 }, placement as Exclude<Placement, { state: "here" }>)).toEqual({
      letter: "E",
      rest: "198",
    });
  });

  it("keeps the name and letter it ran under for a machine the board no longer has", () => {
    expect(
      placementOf(
        task({ status: "done", archivedAt: "2026-11-20", ranOn: { ...ranOn, machineId: null } }),
        project,
        machines,
      ),
    ).toEqual({
      state: "ran",
      machineName: "Engine (old name)",
      prefix: "E",
    });
  });

  it("gives way to a hold, and to where a reopened task will start", () => {
    expect(placementOf(task({ status: "in_progress", ranOn, hold: hold(0) }), project, machines).state).toBe("held");
    expect(placementOf(task({ ranOn, runOn: "engine" }), project, machines).state).toBe("will");
    // Reopened and set to run here: still shows where it ran before.
    expect(placementOf(task({ ranOn, runOn: "here" }), project, machines).state).toBe("ran");
  });
});

describe("placementOf", () => {
  it("is here unless the task, then its project, names a machine", () => {
    expect(placementOf(task(), project, machines)).toEqual({ state: "here" });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
      atLaunch: false,
    });
    expect(placementOf(task(), { ...project, runOn: "engine" }, machines)).toEqual({
      state: "will",
      machine: engine,
      atLaunch: false,
    });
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

  it("hands a Backlog task over when a session starts on it, and a Planned one only when Autopilot starts it", () => {
    expect(placementOf(task({ status: "backlog", runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
      atLaunch: true,
    });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toMatchObject({ atLaunch: false });
  });
});

describe("machineNumberParts", () => {
  const will = { state: "will", machine: engine, atLaunch: false } as const;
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
  const will = { state: "will", machine: engine, atLaunch: false } as const;
  const atLaunch = { state: "will", machine: engine, atLaunch: true } as const;
  const held = {
    state: "held",
    machineId: "engine",
    machineName: "engine",
    machine: engine,
    waiting: 0,
    offline: false,
  } as const;

  it("hands a Backlog task to its machine for any session, saying so as a warning", () => {
    for (const planning of [true, false]) {
      expect(launchElsewhere(atLaunch, planning)).toEqual({
        blocker: null,
        status: {
          level: "warning",
          headline: "This hands the task to engine.",
          detail: "The session runs on engine, and the task stays there until you pull it back.",
        },
      });
    }
    expect(launchElsewhere(atLaunch, true, "t3").status?.detail).toBe(
      "The thread runs on engine, and the task stays there until you pull it back.",
    );
  });

  it("refuses a T3 thread on a machine whose T3 Code can't start one, saying why", () => {
    const off = { ...engine, t3: { state: "not-connected" as const, detail: null } };
    const { blocker, status } = launchElsewhere({ ...atLaunch, machine: off }, true, "t3");
    expect(status?.level).toBe("error");
    expect(blocker).toBe(
      "This thread would start on engine. engine's T3 Code isn't connected: connect it under Settings › Machines › engine.",
    );
    // A CLI session doesn't need it; nor does a thread for a Planned task, which starts here.
    expect(launchElsewhere({ ...atLaunch, machine: off }, true).blocker).toBeNull();
    expect(launchElsewhere({ ...will, machine: off }, true, "t3").blocker).toBeNull();
    expect(launchElsewhere({ ...held, machine: off }, true, "t3").blocker).toContain("isn't connected");
  });

  it("lets a planning thread on a Planned task run here, with a warning that it runs here", () => {
    const { blocker, status } = launchElsewhere(will, true);
    expect(blocker).toBeNull();
    expect(status).toEqual({
      level: "warning",
      headline: "This runs on this machine, not engine.",
      detail: "A Planned task goes to engine when Autopilot's Start planned starts it.",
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

describe("machineT3Blocker", () => {
  const withT3 = (state: NonNullable<Machine["t3"]>["state"] | null) => ({
    ...engine,
    t3: state ? { state, detail: null } : null,
  });

  it("is null while the machine's T3 Code is connected, or not known", () => {
    expect(machineT3Blocker({ state: "will", machine: withT3("connected"), atLaunch: true })).toBeNull();
    expect(machineT3Blocker({ state: "will", machine: withT3(null), atLaunch: true })).toBeNull();
    expect(machineT3Blocker({ state: "here" })).toBeNull();
  });

  it("names the machine and why, for a held task or a Backlog one handed over at launch", () => {
    expect(machineT3Blocker({ state: "will", machine: withT3("not-running"), atLaunch: true })).toEqual({
      machineName: "engine",
      reason: "T3 Code isn't running on engine",
    });
    expect(
      machineT3Blocker({
        state: "held",
        machineId: "engine",
        machineName: "engine",
        machine: withT3("read-only"),
        waiting: 0,
        offline: false,
      })?.reason,
    ).toContain("read-only");
    expect(machineT3Blocker({ state: "will", machine: withT3("error"), atLaunch: false })).toBeNull();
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
