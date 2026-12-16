import {
  machineWait,
  SailLimits,
  type HeldIntent,
  type Machine,
  type MoveCheck,
  type TaskHold,
  type TaskSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  anyMachineNeed,
  anyPreviewText,
  epicRunOnChipText,
  canChooseRunOn,
  canMoveForSession,
  moveBlocker,
  moveOptions,
  moveStartBranch,
  moveStatus,
  withMoveSessionBranch,
  withMoveT3Branch,
  heldLabel,
  launchElsewhere,
  sessionMachine,
  stripShowsMachine,
  machineNumberParts,
  machineNeed,
  MACHINE_LIMIT_MAX,
  stepLimit,
  placementOf,
  lettingGoView,
  stuckPrHandOver,
  placementTitle,
  handOverTo,
  heldSinceText,
  intentBadge,
  intentText,
  waitingAfterUpdate,
  waitingOnHeldText,
  pendingCloneOutcome,
  ranLabel,
  reassignOptions,
  reassignText,
  runOnChipText,
  runOnGroups,
  runOnMenuLabel,
  runOnOptions,
  runsOnMachines,
  OTHER_MACHINES_FOLDER,
  withFolder,
  withoutPlace,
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

describe("where a task back from its machine ran", () => {
  const ranOn = { machineId: "engine", machineName: "Engine (old name)", prefix: "E" };

  it("keeps the machine as history once nothing holds the task, with its current name", () => {
    const placement = placementOf(task({ status: "done", ranOn }), project, machines);
    expect(placement).toEqual({ state: "ran", machineName: "engine", prefix: "E" });
    expect(ranLabel(placement as Extract<Placement, { state: "ran" }>)).toBe("Ran on engine");
    expect(placementTitle(placement)).toBe("Ran on engine. It's back on this board now.");
    expect(machineNumberParts({ number: 198 }, placement as Exclude<Placement, { state: "here" | "any" }>)).toEqual({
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

describe("Any machine (ADR 0039)", () => {
  const pick = (machineId: string | null) => ({
    machineId,
    machineName: machineId ?? "",
    reason: "the most free slots",
    at: "2026-12-15T10:00:00.000Z",
    goAheadAt: null,
    lost: [],
  });

  it("follows the task, then its epic, then its project, and waits for the pick on a cloud board", () => {
    expect(placementOf(task({ runOn: "any" }), project, machines, true)).toEqual({
      state: "any",
      source: "task",
      atLaunch: true,
    });
    expect(placementOf(task({ epicRunOn: "any" }), { ...project, runOn: "engine" }, machines, true)).toMatchObject({
      state: "any",
      source: "epic",
    });
    expect(placementOf(task(), { ...project, runOn: "any" }, machines, true)).toMatchObject({
      state: "any",
      source: "project",
    });
    // A task's own machine wins over its epic's Any machine.
    expect(placementOf(task({ runOn: "engine", epicRunOn: "any" }), project, machines, true)).toMatchObject({
      state: "will",
      machine: engine,
    });
    // An epic's machine wins over the project's.
    expect(placementOf(task({ epicRunOn: "engine" }), { ...project, runOn: "any" }, machines, true)).toMatchObject({
      state: "will",
      machine: engine,
    });
  });

  it("shows the picked machine while the task goes there, and waits again once that pick is dropped", () => {
    const picked = placementOf(task({ runOn: "any", machinePick: pick("engine") }), project, machines, true);
    expect(picked).toMatchObject({ state: "will", machine: engine, picked: true });
    expect(runOnChipText(picked, null, true)).toEqual({ full: "Going to engine", short: "engine" });
    expect(placementOf(task({ runOn: "any", machinePick: pick(null) }), project, machines, true)).toMatchObject({
      state: "any",
    });
  });

  it("says why the board picked the machine that holds it", () => {
    const held = placementOf(
      task({ runOn: "any", hold: hold(0), machinePick: pick("engine") }),
      project,
      machines,
      true,
    );
    expect(placementTitle(held)).toBe(
      "engine holds this task and orders its changes; what you change here goes through it. The board picked it on " +
        "Any machine: the most free slots.",
    );
    // Until the machine is told it may start, a disconnect gives the task back to be picked again.
    expect(held).toMatchObject({ beforeGoAhead: true });
    const started = { ...pick("engine"), goAheadAt: "2026-01-01T00:00:00.000Z" };
    expect(
      placementOf(task({ runOn: "any", hold: hold(0), machinePick: started }), project, machines, true),
    ).not.toHaveProperty("beforeGoAhead");
  });

  it("reads as Any machine on the chip, with no letter on the card and no wait of its own", () => {
    const any = placementOf(task({ runOn: "any" }), project, machines, true);
    expect(runOnChipText(any, null, true)).toEqual({ full: "Run on any machine", short: "Any" });
    expect(placementTitle(any)).toMatch(/^Runs on any machine: when Sail or a session starts it/);
    expect(placementTitle(placementOf(task({ epicRunOn: "any" }), project, machines, true))).toMatch(
      /^Runs on any machine, as its epic says/,
    );
    expect(machineNeed(task({ runOn: "any" }), { ...project, id: "p", title: "App" }, [], true)).toBeNull();
  });

  it("is a choice only on a cloud board, and an epic's menu has no 'no machine'", () => {
    expect(runOnOptions(project, machines).some((o) => o.value === "any")).toBe(false);
    const cloud = runOnOptions({ ...project, runOn: "any" }, machines, undefined, undefined, true);
    expect(cloud.slice(0, 3)).toMatchObject([
      { value: null, label: "Project default", detail: "Any machine" },
      { value: "here", label: "No machine" },
      { value: "any", label: "Any machine" },
    ]);
    const inEpic = runOnOptions(project, machines, undefined, undefined, true, undefined, { epicRunOn: "engine" });
    expect(inEpic[0]).toMatchObject({ value: null, label: "Epic's choice", detail: "engine" });
    const forEpic = runOnOptions(project, machines, undefined, undefined, true, undefined, { epic: true });
    expect(forEpic.map((o) => o.value).slice(0, 2)).toEqual([null, "any"]);
  });

  it("offers only the machine a project's folder is on, on a cloud board", () => {
    const notes = {
      workspaceRoot: null,
      runOn: "engine",
      onMachine: { machineId: "engine", folder: "/home/me/notes" },
    };
    expect(runsOnMachines(notes, true)).toBe(true);
    const options = runOnOptions(notes, [engine, machine("bridge")], undefined, undefined, true);
    expect(options.map((o) => [o.value, o.disabled])).toEqual([
      [null, false],
      ["engine", false],
      ["bridge", true],
    ]);
    expect(options[2]).toMatchObject({ detail: OTHER_MACHINES_FOLDER, group: "waiting", needsSetUp: false });
    // Its card says the task goes nowhere else, not that another machine can be chosen.
    expect(placementTitle(placementOf(task({}), notes, machines, true))).toMatch(
      /^Runs on engine, where its project's folder is: .* and to no other machine\./,
    );
  });

  it("says why the board picked the machine, which machines dropped out, and whose choice a machine is", () => {
    const repicked = placementOf(
      task({ runOn: "any", machinePick: { ...pick("engine"), lost: ["studio"] } }),
      project,
      machines,
      true,
    );
    expect(placementTitle(repicked)).toBe(
      "Going to engine: the board picked it to run this task (the most free slots), and hands it over now. studio " +
        "dropped out before starting it, so the board picked again.",
    );
    // Dropped, and nothing picked yet: it says so on the Any machine chip too.
    const again = placementOf(
      task({ runOn: "any", machinePick: { ...pick(null), lost: ["engine"] } }),
      project,
      machines,
      true,
    );
    expect(placementTitle(again)).toMatch(/engine dropped out before starting it, so the board picked again\.$/);
    const fromEpic = placementOf(task({ epicRunOn: "engine" }), project, machines, true);
    expect(placementTitle(fromEpic)).toMatch(/^Runs on engine, as its epic says: it goes there/);
    expect(placementTitle(placementOf(task({ runOn: "engine" }), project, machines, true))).toMatch(
      /^Runs on engine: it goes there/,
    );
  });

  it("waits for a machine, saying why, when the board's preview finds none", () => {
    const none = { machineId: null, reason: "engine is offline; studio has no free slot", skipped: [] };
    const any = task({ runOn: "any" });
    expect(anyMachineNeed(any, project, machines, true, none)).toEqual({
      kind: "no-machine",
      title: "Waiting for a machine",
      detail:
        "engine is offline; studio has no free slot. The board picks a machine with room as soon as one can take it.",
    });
    const noProvider = { machineId: null, reason: "no provider is switched on (engine)", skipped: [] };
    expect(anyMachineNeed(any, project, machines, true, noProvider)?.detail).toMatch(/^No provider is switched on/);
    // One can take it, it isn't on Any machine, it started, or the board runs tasks itself: nothing to say.
    const some = { machineId: "engine", name: "engine", reason: "the most free slots (2)", runnersUp: [] };
    expect(anyMachineNeed(any, project, machines, true, some)).toBeNull();
    expect(anyMachineNeed(task({ runOn: "engine" }), project, machines, true, none)).toBeNull();
    expect(anyMachineNeed(task({ runOn: "any", status: "in_progress" }), project, machines, true, none)).toBeNull();
    expect(anyMachineNeed(any, project, machines, false, none)).toBeNull();
    const placement = placementOf(any, project, machines, true);
    expect(runOnChipText(placement, null, true, true)).toEqual({ full: "Waiting for a machine", short: "Any" });
  });

  it("previews in the hand-off window where a session started now would go", () => {
    expect(anyPreviewText(undefined)).toEqual({ label: "Any machine", title: null });
    expect(
      anyPreviewText({ machineId: "engine", name: "engine", reason: "the most free slots (2)", runnersUp: [] }),
    ).toEqual({
      label: "Any machine: engine",
      title:
        "Started now, it goes to engine: the most free slots (2). The board picks again as it starts, with the latest " +
        "word of each machine.",
    });
    expect(anyPreviewText({ machineId: null, reason: "engine is offline", skipped: [] })).toEqual({
      label: "Any machine: none free",
      title: "No machine can take it now: engine is offline.",
    });
  });

  it("names where an epic's tasks run: its own choice, or its project's", () => {
    expect(epicRunOnChipText("any", project, machines)).toMatchObject({ full: "Tasks on any machine", short: "Any" });
    expect(epicRunOnChipText("engine", project, machines)).toMatchObject({ full: "Tasks on engine", short: "engine" });
    const followed = epicRunOnChipText(null, { runOn: "studio" }, machines);
    expect(followed).toMatchObject({ full: "Tasks: project default", short: "Default" });
    expect(followed.title).toContain("where its project's do (studio)");
    expect(epicRunOnChipText(null, project, machines).title).toContain("(no machine yet)");
  });

  it("hands nothing over at launch to a fixed machine", () => {
    expect(handOverTo("any", project, machines)).toBeNull();
    expect(handOverTo(null, project, machines, "engine")).toBe("engine");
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

  it("says where a task that hasn't started will run, or where it is going, with a short text for a phone", () => {
    const will = placementOf(task({ runOn: "engine" }), project, machines);
    expect(runOnChipText(will, null)).toEqual({ full: "Run on engine", short: "engine" });
    expect(runOnChipText(will, "engine")).toEqual({ full: "Handing over to engine…", short: "To engine" });
    const here = placementOf(task(), project, machines);
    expect(runOnChipText(here, null)).toEqual({ full: "Run on this machine", short: "Here" });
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

  it("names its project's archive or delete waiting for the task", () => {
    const withIntents = (intents: HeldIntent[]) => ({ id: "t1", hold: { ...hold(0), intents } });
    expect(intentBadge(withIntents([intent("archive_project")]))).toEqual({
      label: "Archiving",
      title: "Its project is archived once engine gives it back",
    });
    expect(intentBadge(withIntents([intent("archive"), intent("delete_project")]))?.label).toBe("Deleting");
    expect(intentText(intent("delete_project"), "t1")).toBe("Delete its project");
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

  it("says this board holds the task until it is handed over, and how to do that now", () => {
    const will = (atLaunch: boolean) => placementTitle({ state: "will", machine: engine, atLaunch });
    for (const title of [will(true), will(false)]) {
      expect(title).toContain(
        "Until then this board holds it, and engine can't change it; pick engine again under Run on to hand it over now.",
      );
    }
    expect(will(false)).toContain("Starts on engine: Sail hands it over");
  });

  it("says whether a held task has started there", () => {
    const at = (status: "backlog" | "planned" | "in_progress") => heldSinceText({ status }, held(0));
    expect(at("backlog")).toBe("Handed to engine, not started yet · stays there until it's pulled back or reassigned");
    expect(at("planned")).toBe(at("backlog"));
    expect(at("in_progress")).toBe(
      "Runs on engine since it started · stays there until it's pulled back or reassigned",
    );
  });

  it("names the machine a pick hands the task to, through the project's default too", () => {
    expect(handOverTo("engine", project, machines)).toBe("engine");
    expect(handOverTo("here", { runOn: "engine" }, machines)).toBeNull();
    expect(handOverTo(null, { runOn: "engine" }, machines)).toBe("engine");
    expect(handOverTo(null, project, machines)).toBeNull();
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

  it("hands a Backlog task over when a session starts on it, and a Planned one only when Sail starts it", () => {
    expect(placementOf(task({ status: "backlog", runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
      atLaunch: true,
    });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toMatchObject({ atLaunch: false });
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

describe("reassigning a held task", () => {
  const held = (status: "in_progress" | "done" = "in_progress") => ({ status, hold: hold(0) });
  const laptop = machine("laptop");
  const box = machine("box");

  it("offers every other machine, and says why one can't have it", () => {
    const checkouts: CheckoutOf = (id) =>
      id === "laptop" ? { state: "ready", path: "~/app" } : { state: "missing", path: "~/old" };
    expect(reassignOptions(held(), project, [engine, laptop, box, studio], checkouts)).toEqual([
      { machineId: "laptop", name: "laptop", disabledReason: null },
      { machineId: "box", name: "box", disabledReason: "~/old isn't there any more" },
      { machineId: "studio", name: "studio", disabledReason: "Can't be reached" },
    ]);
    expect(reassignOptions(held("done"), project, [engine, laptop])).toEqual([]);
    expect(reassignOptions({ status: "in_progress", hold: null }, project, [engine, laptop])).toEqual([]);
  });

  it("says what happens to the old machine's work, whether it is there or not", () => {
    const placement = (connection: Machine["connection"]) =>
      placementOf(task({ status: "in_progress", hold: hold(0) }), project, [machine("engine", connection)]) as Extract<
        Placement,
        { state: "held" }
      >;
    expect(reassignText(placement("connected"), "laptop")).toContain(
      "engine stops its agent and pushes its work first.",
    );
    expect(reassignText(placement("unreachable"), "laptop")).toContain("Once engine is back, its agent is stopped");
  });

  it("knows a machine the board gave up as disconnected", () => {
    const gone = { ...hold(0), disconnectedAt: "2026-12-14T10:00:00.000Z" };
    expect(placementOf(task({ status: "in_progress", hold: gone }), project, [studio])).toMatchObject({
      disconnected: true,
    });
  });
});

describe("machineNumberParts", () => {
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

  it("keeps a machine-made number whole, without the same letter twice", () => {
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("engine"))).toEqual({ letter: "", rest: "#E7" });
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("studio"))).toEqual({
      letter: "S",
      rest: "#E7",
    });
  });
});

describe("runOnMenuLabel", () => {
  const backlog = {
    kind: "task",
    manual: false,
    archivedAt: null,
    status: "backlog",
    runOn: null,
    hold: null,
  } as const;

  it("says the pick is where the session runs for a Backlog task, whichever machine is picked", () => {
    expect(runOnMenuLabel(backlog)).toBe("This session runs on");
    expect(runOnMenuLabel({ ...backlog, runOn: "engine" })).toBe("This session runs on");
    expect(runOnMenuLabel({ ...backlog, runOn: "here" })).toBe("This session runs on");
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
      expect(launchElsewhere(atLaunch, planning, "session", "#237")).toEqual({
        blocker: null,
        status: {
          level: "warning",
          headline: "This hands #237 to engine first.",
          detail: "The session runs on engine, and the task stays there until you pull it back.",
        },
      });
    }
    expect(launchElsewhere(atLaunch, false).status?.headline).toBe("This hands the task to engine first.");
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
      detail: "A Planned task goes to engine when Sail's Start planned starts it.",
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

  it("is null for a Planned task, which starts here until Sail hands it over, and for one that runs here", () => {
    expect(sessionMachine({ state: "will", machine: engine, atLaunch: false })).toBeNull();
    expect(sessionMachine({ state: "here" })).toBeNull();
  });

  it("is the machine the board would pick now for a task on Any machine, and none when it finds none", () => {
    const any = { state: "any", source: "project", atLaunch: true } as const;
    const pick = { machineId: "engine", name: "engine", reason: "the most free slots", runnersUp: [] };
    expect(sessionMachine(any, pick)).toEqual({ machineId: "engine", machineName: "engine" });
    expect(sessionMachine(any, { machineId: null, reason: "engine is offline", skipped: [] })).toBeNull();
    expect(sessionMachine(any, undefined)).toBeNull();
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

  it("ignores what the view showed before this clone started", () => {
    // An earlier try's failure, kept until dismissed, and the view from before the new clone began.
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, false)).toBe("wait");
    expect(pendingCloneOutcome(notSetUp, false)).toBe("wait");
  });
});

describe("withoutPlace", () => {
  const taskChoice = (taskId: string, machineId: string) => ({
    projectId: "p1",
    machineId,
    target: { kind: "task" as const, taskId },
  });
  const projectChoice = (projectId: string) => ({
    projectId,
    machineId: "studio",
    target: { kind: "project" as const },
  });

  it("drops the waiting choice for the task a later choice is made for, and nothing else", () => {
    const waiting = [taskChoice("t1", "studio"), taskChoice("t2", "studio"), projectChoice("p1")];
    // The user picks This machine for t1 while its clone on studio still runs.
    expect(withoutPlace(waiting, { projectId: "p1", target: { kind: "task", taskId: "t1" } })).toEqual([
      taskChoice("t2", "studio"),
      projectChoice("p1"),
    ]);
  });

  it("drops the waiting choice for a project's Runs on, not its tasks' or another project's", () => {
    const waiting = [taskChoice("t1", "studio"), projectChoice("p1"), projectChoice("p2")];
    expect(withoutPlace(waiting, { projectId: "p1", target: { kind: "project" } })).toEqual([
      taskChoice("t1", "studio"),
      projectChoice("p2"),
    ]);
  });
});

describe("moving a started task for a session that writes code (#234)", () => {
  const started = task({ status: "in_progress" as never });
  const held = task({
    status: "in_progress" as never,
    hold: { machineId: "engine", machineName: "engine" } as TaskHold,
  });

  it("offers the move only to a session that writes code on a started task, with a machine to go to", () => {
    expect(canMoveForSession(started, project, machines, true)).toBe(true);
    expect(canMoveForSession(started, project, machines, false)).toBe(false);
    expect(canMoveForSession(task(), project, machines, true)).toBe(false);
    expect(canMoveForSession(started, { workspaceRoot: null, runOn: null }, machines, true)).toBe(false);
    expect(canMoveForSession(started, project, [], true)).toBe(false);
  });

  it("lists this machine and the machines, saying which has the code and which move it", () => {
    const options = moveOptions(held, "#7", project, machines);
    expect(options.map((o) => [o.value, o.detail, o.disabled])).toEqual([
      ["here", "Where the board runs · moves #7 here", false],
      ["engine", "Has #7's code now", false],
      ["studio", "Can't be reached", true],
    ]);
    // No project default: a started task only moves to a machine the user names.
    expect(options.some((o) => o.value === null)).toBe(false);
    const fromHere = moveOptions(started, "#7", project, machines);
    expect(fromHere.find((o) => o.value === "here")?.detail).toBe("Has #7's code now");
    expect(fromHere.find((o) => o.value === "engine")?.detail).toBe("Connected · moves #7 here");
  });

  it("doesn't offer a machine the project isn't set up on", () => {
    const checkoutOf: CheckoutOf = () => ({ state: "not-set-up", path: null });
    const option = moveOptions(started, "#7", project, [engine], checkoutOf).find((o) => o.value === "engine");
    expect(option).toMatchObject({ disabled: true, needsSetUp: false });
    expect(option?.detail).not.toContain("Set up…");
  });

  const check = (patch: Partial<MoveCheck> = {}): MoveCheck => ({
    from: { machineId: "engine", name: "engine" },
    to: { machineId: null, name: "this machine" },
    branch: "aboard/7-abc",
    refusal: null,
    ...patch,
  });

  it("says the board is checking, and holds the launch meanwhile", () => {
    const status = moveStatus({ data: undefined, pending: true, error: null }, "session", "#7", "engine");
    expect(status).toMatchObject({ level: "checking", headline: "Checking engine…" });
    expect(moveBlocker(status)).toContain("Checking engine…");
  });

  it("warns of the move, from or to this machine and between machines", () => {
    expect(moveStatus({ data: check(), pending: false, error: null }, "session", "#7", "engine")).toEqual({
      level: "warning",
      headline: "This moves #7 back to this machine first.",
      detail:
        "engine's work is pushed; this machine fetches it, and the session runs here and carries on from aboard/7-abc.",
    });
    const toEngine = check({
      from: { machineId: null, name: "this machine" },
      to: { machineId: "engine", name: "engine" },
    });
    expect(moveStatus({ data: toEngine, pending: false, error: null }, "t3", "#7", "This machine").headline).toBe(
      "This moves #7 to engine first.",
    );
    const between = check({ to: { machineId: "devbox", name: "devbox" }, branch: null });
    const status = moveStatus({ data: between, pending: false, error: null }, "t3", "#7", "engine");
    expect(status).toMatchObject({
      level: "warning",
      headline: "This moves #7 from engine to devbox first.",
      detail: "engine's work is pushed; the thread runs on devbox.",
    });
    expect(moveBlocker(status)).toBeNull();
  });

  it("refuses with the server's words, offering to take the task back when its machine can't be reached", () => {
    const refusal = {
      reason: "offline" as const,
      headline: "engine can't be reached, so its work can't be checked.",
      detail: "Take #7 back without it, or wait until it's back.",
    };
    const status = moveStatus({ data: check({ refusal }), pending: false, error: null }, "session", "#7", "engine");
    expect(status).toMatchObject({ level: "error", headline: refusal.headline, takeBack: { machineName: "engine" } });
    expect(moveBlocker(status)).toBe(`${refusal.headline} ${refusal.detail}`);
    const unpushed = {
      reason: "unpushed" as const,
      headline: "2 commits on engine aren't pushed.",
      detail: "Push it.",
    };
    expect(
      moveStatus({ data: check({ refusal: unpushed }), pending: false, error: null }, "session", "#7", "engine")
        .takeBack,
    ).toBeUndefined();
  });

  it("says the session carries on from the task's branch only while the workspace starts there", () => {
    const between = check({ to: { machineId: "devbox", name: "devbox" } });
    const line = (startsFrom: string | null) =>
      moveStatus({ data: between, pending: false, error: null }, "session", "#7", "engine", startsFrom).detail;
    expect(line("origin/aboard/7-abc")).toBe(
      "engine's work is pushed; the session runs on devbox and carries on from aboard/7-abc.",
    );
    expect(line("origin/main")).toBe("engine's work is pushed; the session runs on devbox, starting from origin/main.");
    expect(line(null)).toBe("engine's work is pushed; the session runs on devbox.");
  });

  it("starts a moved session from the task's open branch, else any it names", () => {
    expect(
      moveStartBranch([
        { name: "old", inactive: true },
        { name: "aboard/7-abc", inactive: false },
      ]),
    ).toBe("aboard/7-abc");
    expect(moveStartBranch([{ name: "old", inactive: true }])).toBe("old");
    expect(moveStartBranch([])).toBeNull();
    expect(moveStartBranch(undefined)).toBeNull();
  });

  it("adds the branch the move check found to the options, from origin, when the links don't name it", () => {
    const session = withMoveSessionBranch({ branches: ["origin/main"], taskBranches: [] } as never, "aboard/7-session");
    expect(session?.branches).toEqual(["origin/aboard/7-session", "origin/main"]);
    expect(session?.taskBranches).toMatchObject([{ name: "aboard/7-session", worktreePath: null }]);
    const known = { branches: ["origin/aboard/7-pr"], taskBranches: [{ name: "aboard/7-pr" }] } as never;
    expect(withMoveSessionBranch(known, "aboard/7-pr")).toMatchObject({ branches: ["origin/aboard/7-pr"] });
    expect(withMoveSessionBranch(known, null)).toBe(known);
    const t3 = withMoveT3Branch({ refs: [], taskBranches: [] } as never, "aboard/7-session");
    expect(t3?.refs).toEqual([
      { name: "origin/aboard/7-session", isRemote: true, current: false, isDefault: false, worktreePath: null },
    ]);
  });
});

describe("the machine a cloud board's task needs", () => {
  const cloudProject = {
    id: "p1",
    title: "App",
    workspaceRoot: null,
    repository: "github.com/acme/app",
    runOn: null as string | null,
  };
  const full = (over: Partial<Machine>): Machine =>
    ({
      id: "bridge",
      name: "bridge",
      prefix: "B",
      connection: "connected",
      lastSeenAt: null,
      logins: [],
      pushes: null,
      t3: null,
      os: null,
      readiness: null,
      ssh: null,
      version: null,
      note: null,
      runsSail: true,
      projectsSetUp: null,
      ...over,
    }) as Machine;
  const bridge = full({ note: "strong GPU" });
  const away = full({ id: "engine", name: "engine", prefix: "E", connection: "unreachable" });
  const fleet = [bridge, away];
  const need = (patch = {}, on = cloudProject, list: Machine[] = fleet, inCloud = true) =>
    machineNeed(task(patch), on, list, inCloud);

  it("offers a stuck PR's task nobody holds to the machines that can take it, its own first", () => {
    const stuck = (kind: "pr_conflict" | "pr_checks_failing" | "review_failed") => ({
      ...task({ status: "review" }),
      attention: [{ kind, severity: "warning" as const, message: "", key: "k", fingerprint: "f" }],
    });
    const attic = full({ id: "attic", name: "attic", prefix: "A" });
    const offer = (t = stuck("pr_conflict"), on = cloudProject, inCloud = true) =>
      stuckPrHandOver(t, on, [bridge, away, attic], inCloud)?.map((m) => m.name) ?? null;
    expect(offer()).toEqual(["bridge", "attic"]);
    expect(offer(stuck("pr_checks_failing"), { ...cloudProject, runOn: "attic" })).toEqual(["attic", "bridge"]);
    // Nothing a machine would fix, a board that runs tasks itself, or a task a machine has already.
    expect(offer(stuck("review_failed"))).toBeNull();
    expect(offer(stuck("pr_conflict"), cloudProject, false)).toBeNull();
    expect(
      offer({ ...stuck("pr_conflict"), hold: { machineId: "bridge", machineName: "bridge", since: "", waiting: 0 } }),
    ).toBeNull();
    expect(stuckPrHandOver(stuck("pr_conflict"), cloudProject, [away], true)).toBeNull();
  });

  it("asks for one while the task and its project have none", () => {
    expect(need()).toMatchObject({ kind: "choose", title: "Choose a machine" });
    expect(need({ runOn: "here" }, { ...cloudProject, runOn: "bridge" })).toMatchObject({ kind: "choose" });
    expect(need({}, cloudProject, [])?.detail).toContain("Settings, Fleet");
  });

  it("waits for a machine that can't take it, and says why", () => {
    expect(need({ runOn: "engine" })).toMatchObject({ kind: "waiting", title: "Waiting for engine" });
    expect(need({ runOn: "engine" })?.detail).toContain("engine is offline");
    expect(need({}, { ...cloudProject, runOn: "engine" })).toMatchObject({ kind: "waiting" });
    expect(need({ runOn: "engine" })?.detail).toContain("and starts once it can.");
    const gate = { origin: null, approval: null, needed: true, version: "a.b" };
    expect(need({ runOn: "engine", gate })?.detail).toContain("once you approve it and the machine can take it.");
    const bare = full({ projectsSetUp: [] });
    expect(need({ runOn: "bridge" }, cloudProject, [bare])?.detail).toContain("App isn't set up on bridge");
  });

  it("needs nothing once its machine is ready, before it is planned, once it started, or on a local board", () => {
    expect(need({ runOn: "bridge" })).toBeNull();
    expect(need({ status: "backlog" })).toBeNull();
    expect(need({ status: "in_progress", hold: hold(0) })).toBeNull();
    expect(need({}, cloudProject, fleet, false)).toBeNull();
    expect(need({}, { ...cloudProject, repository: null as unknown as string })).toBeNull();
  });

  it("says so on the chip", () => {
    const set = placementOf(task({ runOn: "engine" }), cloudProject, fleet, true);
    expect(runOnChipText(set, null, true, true).full).toBe("Waiting for engine");
    expect(runOnChipText(set, null, true).full).toBe("Run on engine");
    expect(runOnChipText(placementOf(task(), cloudProject, fleet, true), null, true).full).toBe("Choose a machine");
    expect(placementTitle(set)).toContain("you can choose another machine");
  });

  it("sends a Planned task with a session too", () => {
    const set = placementOf(task({ runOn: "bridge" }), cloudProject, fleet, true);
    expect(sessionMachine(set)).toEqual({ machineId: "bridge", machineName: "bridge" });
    expect(launchElsewhere(set, false).blocker).toBeNull();
  });

  it("lists each machine's status and note, and lets one that is away be chosen", () => {
    const waitOf = (id: string) => machineWait(id === "bridge" ? bridge : away, null);
    const option = (id: string, inCloud = true) =>
      runOnOptions(cloudProject, fleet, undefined, undefined, inCloud, waitOf).find((o) => o.value === id);
    expect(option("bridge")).toMatchObject({ detail: "Connected", note: "strong GPU", disabled: false });
    expect(option("engine")).toMatchObject({
      detail: "Offline · tasks wait for it",
      disabled: false,
      group: "offline",
    });
    expect(option("engine")).not.toHaveProperty("note");
    const signedOut = () => ({ reason: "signed-out" as const, detail: "No agent is signed in on bridge" });
    const options = runOnOptions(cloudProject, [bridge], undefined, undefined, true, signedOut);
    expect(options.find((o) => o.value === "bridge")).toMatchObject({ group: "waiting", disabled: false });
    expect(runOnGroups(options).map((g) => g.label)).toEqual([null, "Can't start tasks now"]);
    expect(option("engine", false)).toMatchObject({ detail: "Can't be reached", disabled: true });
    expect(canChooseRunOn(task(), cloudProject, [away], true)).toBe(true);
    // A move takes the machine now, so there it must be reachable.
    const held = { hold: hold(0, "bridge") };
    const moves = moveOptions(held, "#4", cloudProject, fleet, undefined, undefined, true);
    expect(moves.find((o) => o.value === "engine")?.disabled).toBe(true);
  });

  it("steps a machine's limit within what Sail takes", () => {
    expect(stepLimit(2, 1)).toBe(3);
    expect(stepLimit(1, -1)).toBe(1);
    expect(stepLimit(MACHINE_LIMIT_MAX, 1)).toBe(MACHINE_LIMIT_MAX);
    expect(SailLimits.shape.maxConcurrent.safeParse(MACHINE_LIMIT_MAX).success).toBe(true);
    expect(SailLimits.shape.maxConcurrent.safeParse(MACHINE_LIMIT_MAX + 1).success).toBe(false);
  });
});

describe("on a board in the cloud", () => {
  const cloudProject = { workspaceRoot: null, repository: "github.com/acme/app", runOn: null };

  it("offers the machines for a project known by its repository alone", () => {
    expect(canChooseRunOn(task(), cloudProject, machines, true)).toBe(true);
    expect(canChooseRunOn(task(), { ...cloudProject, repository: null }, machines, true)).toBe(false);
    expect(canMoveForSession(task({ status: "in_progress" }), cloudProject, machines, true, true)).toBe(true);
  });

  it("leaves a board on a computer as it was: there, a project without a folder has no machine", () => {
    expect(canChooseRunOn(task(), cloudProject, machines)).toBe(false);
    expect(canMoveForSession(task({ status: "in_progress" }), cloudProject, machines, true)).toBe(false);
  });

  it("never says a task runs where the board is", () => {
    const options = runOnOptions(cloudProject, machines, undefined, undefined, true);
    expect(options.map((o) => `${o.label} ${o.detail}`).join()).not.toContain("his machine");
    expect(options.map((o) => o.label)).toContain("No machine");
    expect(runOnChipText({ state: "here" }, null, true).full).toBe("Choose a machine");
  });

  it("moves a session between machines only", () => {
    const held = { hold: hold(0) };
    const values = (inCloud: boolean) =>
      moveOptions(held, "#4", cloudProject, machines, undefined, undefined, inCloud).map((o) => o.value);
    expect(values(false)).toEqual(["here", "engine", "studio"]);
    expect(values(true)).toEqual(["engine", "studio"]);
  });
});

describe("waiting for a machine to let go", () => {
  const away = { machineId: "engine", machineName: "engine", since: "2026-11-20T00:00:00.000Z" };
  const prLink = (canMerge: boolean): TaskSummary["links"][number] => ({
    id: "pr1",
    taskId: "t",
    label: null,
    syncedAt: null,
    createdAt: "",
    kind: "pr",
    url: "https://github.com/a/b/pull/1",
    ref: { host: "github.com", repo: "a/b", number: 1 },
    snapshot: {
      state: "open",
      title: "x",
      checks: "passing",
      reviewDecision: "approved",
      mergeable: "mergeable",
      headRef: null,
      updatedAt: "2026-11-20T00:00:00.000Z",
      canMerge,
      mergeMethods: ["squash"],
    },
  });

  it("says nothing with no machine to wait for", () => {
    expect(lettingGoView({ status: "review", links: [prLink(true)] })).toBeNull();
  });

  it("offers Merge now only when the wait is all that stops the PR", () => {
    const ready = lettingGoView({ status: "review", links: [prLink(true)], lettingGo: [away] });
    expect(ready).toMatchObject({ title: "Waiting for engine to let go", mergeLinkId: "pr1" });
    expect(ready?.detail).toContain("until engine reconnects and drops its copy");
    expect(lettingGoView({ status: "review", links: [prLink(false)], lettingGo: [away] })?.mergeLinkId).toBeNull();
    expect(lettingGoView({ status: "in_progress", links: [prLink(true)], lettingGo: [away] })?.mergeLinkId).toBeNull();
  });

  it("names every machine it waits for", () => {
    const attic = { ...away, machineId: "attic", machineName: "attic" };
    expect(lettingGoView({ status: "review", links: [], lettingGo: [away, attic] })).toMatchObject({
      title: "Waiting for engine and attic to let go",
    });
  });
});
