import { randomUUID } from "node:crypto";
import {
  ANY_MACHINE,
  customAutomationKey,
  machineListValue,
  SAIL_ORCHESTRATE,
  type MachineProjectState,
  type MachineWait,
} from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import { pickForOperation } from "./operationMachine.ts";
import { pickerNow, pickFor, type PickFleet } from "./picking.ts";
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
  it("is what the board picks from, the task's before the epic's before the project's", () => {
    const { s, bridge, engine, shuttle, add, runOn, projectOn, only, except, pick } = setup();
    const epic = add({ kind: "epic" });
    const task = add({ epicId: epic });
    projectOn(only(engine, shuttle));
    expect(pick(task)).toMatchObject({ name: "Engine" });
    runOn(epic, except(bridge, engine));
    expect(taskRunsOn(s, task)).toMatchObject({ any: true, source: "epic", machineId: null });
    expect(pick(task)).toMatchObject({ machineId: shuttle, runnersUp: [] });
    runOn(task, only(bridge, shuttle));
    expect(pick(task)).toMatchObject({ machineId: bridge, runnersUp: [shuttle] });
  });

  it("counts a machine added later under Any except these, and not under Only these", () => {
    const { s, bridge, engine, shuttle, add, runOn, only, except, pick, offline } = setup();
    for (const id of [bridge, engine]) offline(id);
    const [these, others] = [add(), add()];
    runOn(these, only(bridge, engine));
    runOn(others, except(shuttle));
    expect([pick(these).machineId, pick(others).machineId]).toEqual([null, null]);
    const late = s.fleet.add({
      instanceId: randomUUID(),
      name: "late",
      routes: [{ kind: "socket", deviceId: "late" }],
    });
    expect([pick(these).machineId, pick(others).machineId]).toEqual([null, late.id]);
  });

  it("waits, naming only its own machines, while none of them can take the task", () => {
    const { s, bridge, engine, fleet, add, runOn, only, pick, offline } = setup();
    const task = add();
    runOn(task, only(bridge, engine));
    offline(bridge);
    expect(canTakeNow(s, fleet, task)).toBe(true);
    offline(engine);
    expect(canTakeNow(s, fleet, task)).toBe(false);
    expect(pick(task)).toMatchObject({ machineId: null, reason: "Bridge is offline; Engine is offline" });
  });

  it("leaves a removed machine out, and waits rather than follow the project once none is left", () => {
    const { s, bridge, engine, shuttle, add, runOn, projectOn, only, pick } = setup();
    projectOn(shuttle);
    const task = add();
    runOn(task, only(bridge, engine));
    asOwner(() => s.fleet.remove(bridge));
    expect(pick(task)).toMatchObject({ machineId: engine });
    asOwner(() => s.fleet.remove(engine));
    expect(taskRunsOn(s, task)).toMatchObject({ any: true, source: "task", machineId: null });
    expect(pick(task)).toMatchObject({ machineId: null, reason: expect.stringContaining("has been removed") });
  });

  it("stays a project's choice when one machine is left on the board", () => {
    const { s, bridge, engine, shuttle, project, projectOn, only } = setup();
    projectOn(only(bridge, engine));
    for (const id of [bridge, engine]) asOwner(() => s.fleet.remove(id));
    s.projects.followOnlyMachine();
    expect(s.projects.get(project.id).runOn).toBe(only(bridge, engine));
    expect(s.fleet.list().map((m) => m.id)).toEqual([shuttle]);
  });

  it("no longer goes where a pick made before says once the list leaves that machine out", () => {
    const { s, engine, shuttle, add, runOn, except } = setup();
    const task = add();
    runOn(task, ANY_MACHINE);
    s.machinePicks.picked(task, { id: shuttle, name: "shuttle" }, "free");
    expect(taskRunsOn(s, task).machineId).toBe(shuttle);
    runOn(task, except(shuttle));
    expect(taskRunsOn(s, task)).toMatchObject({ machineId: null, picked: null });
    runOn(task, except(engine));
    expect(taskRunsOn(s, task).machineId).toBe(shuttle);
  });
});

describe("the picks of several tasks at once", () => {
  it("are what each task's own pick is, whatever it may run on", () => {
    const { s, bridge, engine, shuttle, fleet, add, runOn, only, except, offline } = setup();
    const choices = [
      ANY_MACHINE,
      only(bridge, engine),
      only(engine, shuttle),
      except(bridge),
      except(engine, shuttle),
      ANY_MACHINE,
    ];
    const tasks = choices.map((choice) => {
      const id = add();
      runOn(id, choice);
      return id;
    });
    const now = new Date();
    const alone = () => tasks.map((id) => pickFor(s, fleet, id, now));
    const together = () => tasks.map(pickerNow(s, fleet, now));
    expect(together()).toEqual(alone());
    expect(together().map((pick) => pick.machineId)).toEqual([bridge, bridge, engine, engine, bridge, bridge]);
    offline(bridge);
    expect(together()).toEqual(alone());
    expect(together().map((pick) => pick.machineId)).toEqual([engine, engine, engine, engine, null, engine]);
  });

  it("read each machine once, however many tasks there are", () => {
    const { s, fleet, add, runOn } = setup();
    const tasks = Array.from({ length: 12 }, () => add());
    for (const id of tasks) runOn(id, ANY_MACHINE);
    const reading = vi.fn<PickFleet["reading"]>(() => null);
    const checkouts = vi.fn<PickFleet["checkouts"]>(() => []);
    const can = vi.fn<PickFleet["can"]>(() => true);
    const takesWork = vi.spyOn(s.fleet, "takesWork");
    const asked = { ...fleet, reading, checkouts, can };
    pickerNow(s, asked, new Date())(tasks[0]!);
    const once = [reading, checkouts, can, takesWork].map((read) => read.mock.calls.length);
    expect(once).toEqual([3, 3, 6, 3]);
    for (const read of [reading, checkouts, can, takesWork]) read.mockClear();
    tasks.map(pickerNow(s, asked, new Date()));
    expect([reading, checkouts, can, takesWork].map((read) => read.mock.calls.length)).toEqual(once);
  });
});

describe("saving a list", () => {
  it("keeps one way to write it, and says it in words in the Logbook", () => {
    const { s, bridge, engine, shuttle, add, runOn, only, except } = setup();
    const task = add();
    const said = () => s.tasks.detail(task).events.findLast((e) => e.type === "run_on")?.payload;
    expect(runOn(task, `only:${engine},${bridge},${engine}`).runOn).toBe(only(bridge, engine));
    expect(said()).toEqual({ machine: "Bridge or Engine" });
    expect(runOn(task, except(shuttle)).runOn).toBe(except(shuttle));
    expect(said()).toEqual({ machine: "any machine but shuttle" });
    // Only one machine is that machine.
    expect(runOn(task, only(engine)).runOn).toBe(engine);
    expect(said()).toEqual({ machine: "Engine" });
  });

  it("refuses an empty one, and one with a machine the board doesn't have", () => {
    const { engine, add, runOn, projectOn, only, except } = setup();
    const task = add();
    expect(() => runOn(task, "only:")).toThrow("Choose at least one machine");
    expect(() => runOn(task, except(engine, "gone"))).toThrow("No connected machine has the id gone");
    expect(() => projectOn(only(engine, "gone"))).toThrow("No connected machine has the id gone");
  });

  it("is refused only when the project is known not to be set up on any of them", () => {
    const { h, bridge, engine, shuttle, add, runOn, projectOn, only, except } = setup();
    const states: Record<string, MachineProjectState> = { [bridge]: "not-set-up", [engine]: "missing" };
    vi.spyOn(h.integrations.machineProjects, "state").mockImplementation((id) => states[id] ?? "unknown");
    const task = add();
    const why = "App isn't set up on Bridge or Engine: set it up on one of them first";
    expect(() => runOn(task, only(bridge, engine))).toThrow(why);
    expect(() => projectOn(only(bridge, engine))).toThrow(why);
    // One that can't say yet is enough, and Any except these names none to run on.
    expect(runOn(task, only(bridge, engine, shuttle)).runOn).toBe(only(bridge, engine, shuttle));
    expect(runOn(task, except(shuttle)).runOn).toBe(except(shuttle));
  });

  it("isn't for a project that is a folder on one machine", () => {
    const { s, bridge, engine, only } = setup();
    const folder = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: engine, folder: "/home/me/notes" } }),
    );
    const task = asOwner(() => s.tasks.create({ projectId: folder.id, title: "Tidy", plan: PLAN }));
    expect(() => asOwner(() => s.tasks.setRunOn(task.id, only(bridge, engine), "user"))).toThrow("Engine");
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

  it("is what each run picks from, over the project's machine", () => {
    const { s, bridge, engine, shuttle, fleet, offline, projectOn, only, except, pin, orchestrate, nightly, work } =
      scheduled();
    projectOn(bridge);
    pin(only(shuttle, engine));
    orchestrate(only(shuttle, engine));
    for (const its of [nightly, work]) {
      expect(workMachine(s, fleet, its, true)).toMatchObject({ machine: { id: engine } });
      expect(sailPlace(s, fleet, its)).toMatchObject({
        any: true,
        list: "Engine or shuttle",
        among: [engine, shuttle],
        source: "automation",
        picked: only(engine, shuttle),
      });
    }
    offline(engine);
    for (const its of [nightly, work])
      expect(workMachine(s, fleet, its, true)).toMatchObject({ machine: { id: shuttle } });
    offline(shuttle);
    expect(workMachine(s, fleet, nightly, true).wait).toMatchObject({
      reason: "none-free",
      detail: "Engine is offline; shuttle is offline",
    });
    pin(except(shuttle, engine));
    expect(workMachine(s, fleet, nightly, true)).toMatchObject({ machine: { id: bridge } });
  });

  it("is saved one way, and refused empty or with a machine the board doesn't have", () => {
    const { bridge, engine, only, except, pin, orchestrate } = scheduled();
    for (const save of [pin, orchestrate]) {
      expect(save(`except:${[engine, bridge].sort().reverse().join(",")}`)).toBe(except(engine, bridge));
      // One machine under Only these is that machine.
      expect(save(only(engine))).toBe(engine);
      expect(() => save("only:")).toThrow("Choose at least one machine");
      expect(() => save(except(engine, "gone"))).toThrow("No connected machine has the id gone");
      expect(save(null)).toBeNull();
    }
  });

  it("waits once every machine on it is removed, rather than follow the project", () => {
    const { s, bridge, engine, shuttle, fleet, projectOn, only, pin, nightly } = scheduled();
    projectOn(bridge);
    pin(only(engine, shuttle));
    for (const id of [engine, shuttle]) asOwner(() => s.fleet.remove(id));
    expect(workMachine(s, fleet, nightly, true)).toMatchObject({ machine: null, wait: { reason: "none-free" } });
    expect(sailPlace(s, fleet, nightly)).toMatchObject({ list: "No machine left", source: "automation" });
  });

  it("keeps a run off a folder project's machine that it leaves out, and says why", () => {
    const { s, bridge, engine, shuttle, fleet, only, except, pin, nightly } = scheduled();
    const notes = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: shuttle, folder: "/srv/notes" } }),
    );
    const its = { ...nightly, projectId: notes.id };
    const looks = { automation: SAIL_ORCHESTRATE, projectId: notes.id };
    const pinBoth = (value: string | null) => {
      pin(value);
      s.workPlaces.setOrchestrateMachine(notes.id, value);
    };
    const detail = "Its folder is on shuttle, which this automation isn't allowed to run on";
    for (const list of [only(bridge, engine), except(shuttle)]) {
      pinBoth(list);
      for (const work of [its, looks]) {
        expect(workMachine(s, fleet, work, true)).toEqual({ machine: null, wait: { reason: "left-out", detail } });
        expect(sailPlace(s, fleet, work)).toMatchObject({ machineName: "shuttle", any: false, wait: { detail } });
      }
    }
    // One that lets it there, or no list at all.
    for (const allowed of [only(engine, shuttle), except(engine), ANY_MACHINE, null]) {
      pinBoth(allowed);
      for (const work of [its, looks]) {
        expect(workMachine(s, fleet, work, true)).toMatchObject({ machine: { id: shuttle }, wait: null });
      }
    }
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
  it("leaves the machine out of Any machine and Any except these, saying so", () => {
    const { s, bridge, engine, shuttle, fleet, add, runOn, projectOn, except, pick, work, offline } = setup();
    s.fleet.update(bridge, { takesWork: "picked" });
    const task = add();
    for (const choice of [ANY_MACHINE, except(shuttle)]) {
      runOn(task, choice);
      expect(pick(task)).toMatchObject({ machineId: engine });
      projectOn(choice);
      expect(workMachine(s, fleet, work, true)).toMatchObject({ machine: { id: engine } });
    }
    // The editor's warnings look only at the machines a run may go to.
    expect(sailPlace(s, fleet, work).among).toEqual([engine]);
    projectOn(ANY_MACHINE);
    expect(sailPlace(s, fleet, work).among).toEqual([engine, shuttle]);
    s.fleet.update(shuttle, { takesWork: "no" });
    expect(sailPlace(s, fleet, work).among).toEqual([engine]);
    s.fleet.update(shuttle, { takesWork: "yes" });
    projectOn(except(shuttle));
    offline(engine);
    expect(pick(task).reason).toBe("Bridge only takes tasks you pick it for; Engine is offline");
    expect(pickForOperation(s, fleet, {})).toMatchObject({ machineId: shuttle });
  });

  it("isn't gone back to by a task's automations, unless what the task follows picks it", () => {
    const { s, bridge, engine, shuttle, fleet, add, projectOn, only, except } = setup();
    const task = add();
    s.holds.place(task, bridge, "user");
    s.holds.unplace(task, "user");
    const goesTo = (choice: string) => {
      projectOn(choice);
      return taskWorkMachine(s, fleet, task, true).machine?.id;
    };
    expect(goesTo(ANY_MACHINE)).toBe(bridge);
    s.fleet.update(bridge, { takesWork: "picked" });
    expect([goesTo(ANY_MACHINE), goesTo(except(shuttle)), goesTo(engine)]).toEqual([engine, engine, engine]);
    expect([goesTo(only(bridge, engine)), goesTo(bridge)]).toEqual([bridge, bridge]);
  });

  it("takes what names it, or lists it under Only these", () => {
    const { s, bridge, engine, project, fleet, add, runOn, projectOn, only, pick, work } = setup();
    s.fleet.update(bridge, { takesWork: "picked" });
    const task = add();
    runOn(task, only(bridge, engine));
    expect(pick(task)).toMatchObject({ machineId: bridge });
    runOn(task, bridge);
    expect(canTakeNow(s, fleet, task)).toBe(true);
    projectOn(bridge);
    expect(workMachine(s, fleet, work, true)).toMatchObject({ machine: { id: bridge } });
    expect(pickForOperation(s, fleet, { projectId: project.id })).toMatchObject({ machineId: bridge });
    expect(pickForOperation(s, fleet, { prefer: bridge })).toMatchObject({ machineId: bridge });
  });
});
