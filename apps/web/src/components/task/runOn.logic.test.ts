import type { HeldIntent, Machine, TaskHold } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canChooseRunOn,
  heldLabel,
  launchElsewhere,
  sessionMachine,
  stripShowsMachine,
  machineNumberParts,
  placementOf,
  placementTitle,
  intentBadge,
  intentText,
  waitingAfterUpdate,
  waitingOnHeldText,
  ranLabel,
  runOnOptions,
  withFolder,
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
  const held = (waiting: number, offline = false, intents: HeldIntent[] = []) =>
    ({
      state: "held",
      machineId: "engine",
      machineName: "engine",
      machine: engine,
      waiting,
      intents,
      offline,
    }) as Extract<Placement, { state: "held" }>;
  const intent = (action: HeldIntent["action"], targetId = "t1"): HeldIntent => ({
    id: `i-${action}`,
    action,
    targetId,
    requestedAt: "2026-11-29T10:00:00.000Z",
  });

  it("says where the task is, how many edits wait, and that a machine is offline", () => {
    expect(heldLabel(held(0))).toBe("On engine");
    expect(heldLabel(held(2))).toBe("On engine · 2 waiting");
    expect(heldLabel(held(2, true))).toBe("engine · offline");
  });

  it("counts an archive, delete or move waiting for the machine with the edits", () => {
    expect(heldLabel(held(1, false, [intent("archive")]))).toBe("On engine · 2 waiting");
    expect(placementTitle(held(0, false, [intent("archive")]))).toContain(
      "Archive is waiting for it: done once engine gives the task back.",
    );
    expect(placementTitle(held(0, false, [intent("archive"), intent("move_project")]))).toContain(
      "Archive and move to another project are waiting for it",
    );
  });

  it("names a waiting action on the card and in the panel", () => {
    const withIntents = (intents: HeldIntent[]) => ({ id: "t1", hold: { ...hold(0), intents } });
    expect(intentBadge(withIntents([]))).toBeNull();
    expect(intentBadge(withIntents([intent("archive")]))).toEqual({
      label: "Archiving",
      title: "Archived once engine gives it back",
    });
    expect(intentBadge(withIntents([intent("move_project")]))?.label).toBe("Moving");
    expect(intentBadge(withIntents([intent("archive"), intent("delete")]))?.label).toBe("Deleting");
    expect(intentBadge(withIntents([intent("archive", "epic")]))?.title).toBe(
      "With its epic: archived once engine gives it back",
    );
    expect(intentText(intent("archive"), "t1")).toBe("Archive");
    expect(intentText(intent("archive", "epic"), "t1")).toBe("Archive its epic");
  });

  it("shows an epic's action waiting for held tasks of it on the epic", () => {
    const waiting = { action: "archive" as const, tasks: ["#3"], machines: ["engine"] };
    expect(intentBadge({ id: "epic", hold: null, waitingOnHeld: [waiting] })).toEqual({
      label: "Archiving",
      title: "Archived once #3 is back from engine",
    });
    expect(waitingOnHeldText({ action: "delete", tasks: ["#3", "#E5"], machines: ["engine", "studio"] })).toBe(
      "Deleted once #3 and #E5 are back from engine and studio",
    );
    expect(intentBadge({ id: "epic", hold: null })).toBeNull();
  });

  it("tells an archive or move that waits from one that happened", () => {
    const detail = {
      number: 239,
      kind: "task" as const,
      archivedAt: null,
      projectId: "p1",
      hold: hold(0),
    };
    expect(waitingAfterUpdate({ archived: true }, detail)).toMatchObject({
      action: "archive",
      title: "#239 is archived once engine gives it back",
    });
    expect(waitingAfterUpdate({ projectId: "p2" }, detail)).toMatchObject({ action: "move_project" });
    expect(waitingAfterUpdate({ archived: true }, { ...detail, archivedAt: "2026-11-29T10:00:00.000Z" })).toBeNull();
    expect(waitingAfterUpdate({ projectId: "p1" }, detail)).toBeNull();
    expect(waitingAfterUpdate({ archived: true }, { ...detail, kind: "epic", hold: null })?.title).toBe(
      "#239 is archived once its tasks are back from their machine",
    );
  });

  it("explains the waiting edits in the hover", () => {
    expect(placementTitle(held(1))).toContain("1 change made here is waiting for it");
    expect(placementTitle(held(3))).toContain("3 changes made here are waiting for it");
    expect(placementTitle({ state: "here" })).toBeNull();
  });

  it("names the folder the task works in where it runs, once it is known", () => {
    expect(withFolder("Held there.", held(0), "~/Projects/aboard")).toBe(
      "Held there. Its folder there: ~/Projects/aboard.",
    );
    expect(withFolder("Runs here.", { state: "here" }, "/home/me/aboard")).toBe("Runs here. Folder: /home/me/aboard.");
    expect(withFolder("Held there.", held(0), null)).toBe("Held there.");
    // Back from its machine, it runs here again: the folder is this board's.
    expect(withFolder("Runs here.", { state: "ran", machineName: "engine", prefix: "E" }, "/home/me/aboard")).toBe(
      "Runs here. Folder: /home/me/aboard.",
    );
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

describe("a machine that can't open CLI sessions", () => {
  it("stays a choice, saying so, since its runs and threads still work", () => {
    const noTmux = {
      ...engine,
      readiness: [{ id: "tmux", group: "cli" as const, state: "missing" as const, detail: null, fix: null }],
    };
    expect(runOnOptions(project, [noTmux])[2]).toMatchObject({
      value: "engine",
      detail: "Connected · no CLI sessions until it's fixed",
      disabled: false,
    });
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
      intents: [],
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
    intents: [],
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

describe("sessionMachine", () => {
  it("is the machine holding the task, or the one a Backlog task is handed to at launch", () => {
    expect(sessionMachine({ state: "will", machine: engine, atLaunch: true })).toEqual({
      machineId: "engine",
      machineName: "engine",
    });
    expect(
      sessionMachine({
        state: "held",
        machineId: "studio",
        machineName: "studio",
        machine: studio,
        waiting: 0,
        intents: [],
        offline: true,
      }),
    ).toEqual({ machineId: "studio", machineName: "studio" });
  });

  it("is null for a Planned task, which starts here until Autopilot hands it over, and for one that runs here", () => {
    expect(sessionMachine({ state: "will", machine: engine, atLaunch: false })).toBeNull();
    expect(sessionMachine({ state: "here" })).toBeNull();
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
      intents: [],
      offline: false,
    } as const;
    expect(stripShowsMachine(held, false)).toBe(true);
  });
});
