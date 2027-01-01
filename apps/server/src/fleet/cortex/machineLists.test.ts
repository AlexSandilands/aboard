import { randomUUID } from "node:crypto";
import {
  ANY_MACHINE,
  customAutomationKey,
  machineListValue,
  SAIL_ORCHESTRATE,
  type MachineWait,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import { pickForOperation } from "./operationMachine.ts";
import { pickFor, type PickFleet } from "./picking.ts";
import { canTakeNow } from "./startOn.ts";
import { sailPlace, taskWorkMachine, workMachine } from "./workWait.ts";

// A list of machines (docs/features/fleet.md#several-machines, ADR 0054): Any machine with fewer to choose from, for a
// task, its epic and its project, and for everything that picks a machine; and Takes new work's middle setting.

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

/** A board with Bridge, Engine and shuttle, each of which can take anything unless `waits` says why not. */
function setup() {
  const h = createTestHarness({ role: "cortex" });
  const s = h.services;
  const machine = (name: string) =>
    s.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: `device-${name}` }] }).id;
  const [bridge, engine, shuttle] = [machine("Bridge"), machine("Engine"), machine("shuttle")];
  const project = asOwner(() => s.projects.create({ title: "App", repository: "github.com/acme/app" }));
  const waits = new Map<string, MachineWait>();
  const offline = (id: string) => waits.set(id, { reason: "offline", detail: `${s.fleet.get(id).name} is offline` });
  const fleet: PickFleet = {
    waitFor: (id) => waits.get(id) ?? null,
    can: () => true,
    checkouts: () => [],
    clonesProjects: () => false,
    reading: () => null,
  };
  const add = (over: { epicId?: string; kind?: "epic" } = {}) =>
    asOwner(() =>
      s.tasks.create({ projectId: project.id, title: "Ship it", ...(over.kind ? {} : { plan: PLAN }), ...over }),
    ).id;
  const runOn = (id: string, value: string | null) => asOwner(() => s.tasks.setRunOn(id, value, "user"));
  const projectOn = (value: string | null) => asOwner(() => s.projects.update(project.id, { runOn: value }));
  const only = (...ids: string[]) => machineListValue("only", ids);
  const except = (...ids: string[]) => machineListValue("except", ids);
  const pick = (id: string) => pickFor(s, fleet, id, new Date());
  const work = { automation: SAIL_ORCHESTRATE, projectId: project.id };
  return {
    h,
    s,
    bridge,
    engine,
    shuttle,
    project,
    fleet,
    offline,
    waits,
    add,
    runOn,
    projectOn,
    only,
    except,
    pick,
    work,
  };
}

describe("a list on a task, an epic and a project", () => {
  it("is what the board picks from, the nearest one alone, and waits rather than go outside it", () => {
    const { s, bridge, engine, shuttle, fleet, add, runOn, projectOn, only, except, pick, offline } = setup();
    const epic = add({ kind: "epic" });
    const [task, other] = [add({ epicId: epic }), add()];
    projectOn(only(engine, shuttle));
    expect(pick(task)).toMatchObject({ machineId: engine, runnersUp: [shuttle] });
    runOn(epic, except(bridge, engine));
    expect(pick(task)).toMatchObject({ machineId: shuttle, runnersUp: [] });
    // A pick made before counts only while the list has that machine.
    s.machinePicks.picked(task, { id: shuttle, name: "shuttle" }, "free");
    expect(taskRunsOn(s, task).machineId).toBe(shuttle);
    runOn(task, only(bridge, engine));
    expect(taskRunsOn(s, task)).toMatchObject({ any: true, source: "task", machineId: null });
    expect(pick(task)).toMatchObject({ machineId: bridge, runnersUp: [engine] });

    offline(bridge);
    expect(canTakeNow(s, fleet, task)).toBe(true);
    offline(engine);
    expect(canTakeNow(s, fleet, task)).toBe(false);
    expect(pick(task)).toMatchObject({ machineId: null, reason: "Bridge is offline; Engine is offline" });
    // One added later is in Any except these, and not in Only these.
    runOn(other, except(shuttle));
    const late = s.fleet.add({
      instanceId: randomUUID(),
      name: "late",
      routes: [{ kind: "socket", deviceId: "late" }],
    });
    expect([pick(task).machineId, pick(other).machineId]).toEqual([null, late.id]);
    // With every machine on it gone, a task's list still doesn't follow the epic's or the project's.
    for (const id of [bridge, engine]) asOwner(() => s.fleet.remove(id));
    expect(pick(task)).toMatchObject({ machineId: null, reason: expect.stringContaining("has been removed") });
  });
});

describe("work that isn't a task's start", () => {
  it("stays off a folder's machine that the list of a task or an epic moved there leaves out", () => {
    const { s, bridge, engine, shuttle, fleet, add, runOn, only, except } = setup();
    const notes = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: shuttle, folder: "/srv/notes" } }),
    );
    const detail = "Its folder is on shuttle, which this task isn't allowed to run on";
    const move = (id: string) => asOwner(() => s.tasks.update(id, { projectId: notes.id }, "user"));
    for (const [list, allowed] of [
      [only(bridge, engine), false],
      [except(shuttle), false],
      [only(engine, shuttle), true],
      [except(engine), true],
    ] as const) {
      const [task, epic] = [add(), add({ kind: "epic" })];
      const child = add({ epicId: epic });
      runOn(task, list);
      runOn(epic, list);
      for (const id of [task, epic]) move(id);
      for (const id of [task, child]) {
        expect(s.tasks.summary(id).projectId).toBe(notes.id);
        expect(taskRunsOn(s, id).list).toBeDefined();
        expect(taskWorkMachine(s, fleet, id, true)).toMatchObject(
          allowed ? { machine: { id: shuttle }, wait: null } : { machine: null, wait: { reason: "left-out", detail } },
        );
      }
      // The owner can still set the task to the folder's machine.
      if (!allowed) runOn(task, shuttle);
      expect(taskWorkMachine(s, fleet, task, true)).toMatchObject({ machine: { id: shuttle } });
    }
    // One machine picked by itself still gives way to the folder's.
    const pinned = add();
    runOn(pinned, engine);
    move(pinned);
    expect(taskWorkMachine(s, fleet, pinned, true)).toMatchObject({ machine: { id: shuttle } });
  });

  it("keeps to the project's list: Orchestrate, and an operation in the project", () => {
    const { s, bridge, engine, shuttle, project, fleet, offline, projectOn, only, work } = setup();
    projectOn(only(engine, shuttle));
    expect(workMachine(s, fleet, work, true)).toMatchObject({ machine: { id: engine } });
    expect(sailPlace(s, fleet, work)).toMatchObject({ any: true, list: "Engine or shuttle", source: "project" });
    expect(pickForOperation(s, fleet, { projectId: project.id })).toMatchObject({ machineId: engine });
    // One named for the operation may be any machine: the one that holds the task, say.
    expect(pickForOperation(s, fleet, { projectId: project.id, prefer: bridge })).toMatchObject({ machineId: bridge });
    for (const id of [engine, shuttle]) offline(id);
    expect(workMachine(s, fleet, work, true).wait).toMatchObject({
      reason: "none-free",
      detail: "Engine is offline; shuttle is offline",
    });
  });

  it("keeps to the task's list where no machine holds it: its automations, reviews and merge checks", () => {
    const { s, bridge, engine, shuttle, project, fleet, add, runOn, projectOn, only, except } = setup();
    const task = add();
    projectOn(except(bridge));
    expect(taskWorkMachine(s, fleet, task, true)).toMatchObject({ machine: { id: engine } });
    // The machine it ran on is gone back to only while the list has it.
    s.holds.place(task, bridge, "user");
    s.holds.unplace(task, "user");
    expect(s.tasks.summary(task).ranOn?.machineId).toBe(bridge);
    runOn(task, null);
    expect(taskWorkMachine(s, fleet, task, true)).toMatchObject({ machine: { id: engine } });
    projectOn(except(engine));
    expect(taskWorkMachine(s, fleet, task, true)).toMatchObject({ machine: { id: bridge } });
    runOn(task, only(engine, shuttle));
    const need = { projectId: project.id, taskId: task };
    expect(pickForOperation(s, fleet, need)).toMatchObject({ machineId: engine });
  });
});

describe("an automation's own list", () => {
  /** A scheduled automation of the board, on for every project. */
  function scheduled() {
    const all = setup();
    const { s, project } = all;
    const custom = asOwner(() =>
      s.customAutomations.create({
        name: "Nightly",
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
        action: { kind: "shell", command: "true" },
      } as never),
    );
    const pin = (value: string | null) => asOwner(() => s.customAutomations.setMachine(custom.id, value)).machineId;
    const orchestrate = (value: string | null) => s.workPlaces.setOrchestrateMachine(project.id, value).picked;
    const nightly = { automation: customAutomationKey(custom.id), projectId: project.id };
    return { ...all, custom, pin, orchestrate, nightly };
  }

  it("is what each run picks from, over the project's machine, and waits rather than go outside it", () => {
    const { s, bridge, engine, shuttle, fleet, offline, projectOn, only, except, pin, orchestrate, nightly, work } =
      scheduled();
    projectOn(bridge);
    pin(only(shuttle, engine));
    orchestrate(only(shuttle, engine));
    const goTo = () => [nightly, work].map((its) => workMachine(s, fleet, its, true).machine?.id ?? null);
    expect(goTo()).toEqual([engine, engine]);
    offline(engine);
    expect(goTo()).toEqual([shuttle, shuttle]);
    offline(shuttle);
    expect(goTo()).toEqual([null, null]);
    for (const id of [engine, shuttle]) asOwner(() => s.fleet.remove(id));
    expect(goTo()).toEqual([null, null]);

    // A folder project's machine is the only one with the folder: a list without it lets nothing run.
    const notes = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: bridge, folder: "/srv/notes" } }),
    );
    const there = () => workMachine(s, fleet, { ...nightly, projectId: notes.id }, true);
    pin(ANY_MACHINE);
    expect(there()).toMatchObject({ machine: { id: bridge } });
    pin(except(bridge));
    expect(there()).toMatchObject({ machine: null, wait: { reason: "left-out" } });
  });

  it("names the new install of a machine that was replaced, also where a change waits for a yes", () => {
    const { h, s, bridge, engine, shuttle, project, custom, only, except, pin, orchestrate } = scheduled();
    pin(only(bridge, engine));
    orchestrate(except(engine));
    const automation = { name: "Nightly", trigger: custom.trigger, action: custom.action } as never;
    s.automationRequests.propose({ automation, note: "", replaces: "Nightly" }, { machineId: except(engine, shuttle) });
    const fresh = s.fleet.add({
      instanceId: randomUUID(),
      name: "Engine 2",
      routes: [{ kind: "socket", deviceId: "new" }],
    }).id;
    createRepos(h.db).fleet.give(engine, fresh);
    expect(s.customAutomations.get(custom.id)).toMatchObject({
      machineId: only(bridge, fresh),
      proposal: { machineId: except(fresh, shuttle) },
    });
    expect(s.workPlaces.placeOf(SAIL_ORCHESTRATE, project.id).picked).toBe(except(fresh));
  });
});

describe("Takes new work: only tasks I pick it for", () => {
  it("gives the machine only what names it or lists it under Only these", () => {
    const { s, bridge, engine, shuttle, project, fleet, add, runOn, projectOn, only, except, pick, work } = setup();
    s.fleet.update(bridge, { takesWork: "picked" });
    const [task, ranThere] = [add(), add()];
    s.holds.place(ranThere, bridge, "user");
    s.holds.unplace(ranThere, "user");
    /** Where a task's start, a task's automation on the machine it ran on, a project's work and an operation go. */
    const goTo = (choice: string) => {
      runOn(task, choice);
      projectOn(choice);
      return [
        choice === bridge ? (canTakeNow(s, fleet, task) ? bridge : null) : pick(task).machineId,
        taskWorkMachine(s, fleet, ranThere, true).machine?.id,
        workMachine(s, fleet, work, true).machine?.id,
        pickForOperation(s, fleet, { projectId: project.id })?.machineId,
      ];
    };
    for (const open of [ANY_MACHINE, except(shuttle)]) expect(goTo(open)).toEqual([engine, engine, engine, engine]);
    for (const named of [only(bridge, engine), bridge]) expect(goTo(named)).toEqual([bridge, bridge, bridge, bridge]);
  });
});
