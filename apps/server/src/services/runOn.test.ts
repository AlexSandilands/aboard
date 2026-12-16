import { randomUUID } from "node:crypto";
import { RUN_HERE, type MachineRoute } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../errors.ts";
import { createRepos } from "../db/repos/index.ts";
import { renderTaskDetail } from "../mcp/format.ts";
import { taskRunsOn } from "./runOn.ts";
import { createTestHarness } from "../test/harness.ts";

// Where a task runs (fleet.md#choosing-the-machine): the task's choice, the project's default, and the lock.

const routes: MachineRoute[] = [{ kind: "socket" as const, deviceId: "device-1" }];

function setup() {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", workspaceRoot: "/work/alpha" });
  const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Build it",
    plan: { phases: [{ title: "Build", steps: [{ title: "Do it" }] }] },
    actor: "u",
  });
  return { h, s, project, engine, task };
}

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
};

describe("where a task runs", () => {
  it("sets a task's machine, says so in its Logbook, and clears it", () => {
    const { s, engine, task } = setup();
    expect(s.tasks.setRunOn(task.id, engine.id, "user").runOn).toBe(engine.id);
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({ type: "run_on", payload: { machine: "engine" } });
    expect(s.tasks.setRunOn(task.id, RUN_HERE, "user").runOn).toBe(RUN_HERE);
    expect(s.tasks.setRunOn(task.id, null, "user").runOn).toBeNull();
  });

  it("refuses a machine the board doesn't have, an epic and a manual task", () => {
    const { s, project, task } = setup();
    expect(codeOf(() => s.tasks.setRunOn(task.id, "nope", "user"))).toBe("VALIDATION");
    const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic", actor: "u" });
    expect(codeOf(() => s.tasks.setRunOn(epic.id, RUN_HERE, "user"))).toBe("VALIDATION");
    const manual = s.tasks.create({ projectId: project.id, title: "Call", manual: true, actor: "u" });
    expect(codeOf(() => s.tasks.setRunOn(manual.id, RUN_HERE, "user"))).toBe("VALIDATION");
  });

  it("locks once the task has started, and while a machine holds it", () => {
    const { h, s, engine, task } = setup();
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    expect(codeOf(() => s.tasks.setRunOn(task.id, engine.id, "user"))).toBe("CONFLICT");
    s.tasks.move(task.id, { status: "planned" }, "user");
    h.db
      .prepare("INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, 0)")
      .run(task.id, engine.id, new Date().toISOString());
    expect(codeOf(() => s.tasks.setRunOn(task.id, RUN_HERE, "user"))).toBe("CONFLICT");
  });

  it("keeps a project's default, which a machine the board doesn't have can't be", () => {
    const { s, project, engine } = setup();
    expect(s.projects.update(project.id, { runOn: engine.id }).runOn).toBe(engine.id);
    expect(s.projects.update(project.id, { runOn: RUN_HERE }).runOn).toBeNull();
    expect(codeOf(() => s.projects.update(project.id, { runOn: "nope" }))).toBe("VALIDATION");
  });
});

describe("where a task runs, in get_task", () => {
  it("names the machine a task will start on, and that only the user changes it", () => {
    const { s, task } = setup();
    const detail = s.tasks.detail(task.id);
    const text = renderTaskDetail(detail, undefined, { startsOn: { machineName: "engine", source: "project" } });
    expect(text).toContain("Machine: engine (its project's default; Sail hands the task to it when it starts the task");
    expect(text).toContain(
      "Until then the board still holds it, so it can be changed on the board but not from engine",
    );
    expect(text).toContain("Change it with update_task(machine) only when the user says so");
    expect(renderTaskDetail(detail, undefined)).not.toContain("Machine:");
  });

  it("says a Backlog task goes to its machine with the first session the user starts on it", () => {
    const { s, project } = setup();
    const backlog = s.tasks.create({ projectId: project.id, title: "Shape it", actor: "u" });
    expect(s.tasks.summary(backlog.id).status).toBe("backlog");
    const text = renderTaskDetail(s.tasks.detail(backlog.id), undefined, {
      startsOn: { machineName: "engine", source: "task" },
    });
    expect(text).toContain(
      "Machine: engine (the user's choice; a session the user starts on it from the board hands the task to it first",
    );
  });

  it("says a held task is let go once it is finished, and that the user can move it to another machine", () => {
    const { s, task } = setup();
    const held = { ...s.tasks.detail(task.id), hold: { machineId: "m", machineName: "engine", since: "" } };
    const text = renderTaskDetail(held, undefined);
    expect(text).toContain("Held by: engine");
    expect(text).toContain("every change, yours included, is made on the board");
    expect(text).toContain("Once it is finished (Done, Won't do or archived) and nothing works on it there");
    expect(text).toContain("The user can move it to another machine at any time");
    expect(text).not.toContain("Ran on:");
  });

  it("says where a task that is back from its machine ran", () => {
    const { s, task } = setup();
    const back = { ...s.tasks.detail(task.id), ranOn: { machineId: "m", machineName: "engine", prefix: "E" } };
    expect(renderTaskDetail(back, undefined)).toContain("Ran on: engine (the machine that last held this task");
    expect(renderTaskDetail(s.tasks.detail(task.id), undefined)).not.toContain("Ran on:");
  });
});

describe("where a task runs on a cloud board (ADR 0039)", () => {
  function cloud() {
    const h = createTestHarness({ role: "cortex" });
    const s = h.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const add = (name: string) => s.fleet.add({ instanceId: randomUUID(), name, routes });
    const make = (title: string, epicId?: string) =>
      s.tasks.create({ projectId: project.id, title, actor: "u", ...(epicId ? { epicId } : {}) });
    return { h, s, project, add, make };
  }

  it("follows the task, then its epic, then its project", () => {
    const { s, project, add, make } = cloud();
    const [engine, studio] = [add("engine"), add("studio")];
    const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic", actor: "u" });
    const task = make("Loose in the epic", epic.id);
    const where = () => taskRunsOn(s, task.id);
    expect(where()).toMatchObject({ machineId: null, source: "board", any: false });
    s.projects.update(project.id, { runOn: "any" });
    expect(where()).toMatchObject({ machineId: null, source: "project", any: true, picked: null });
    s.tasks.setRunOn(epic.id, engine.id, "user");
    expect(where()).toMatchObject({ machineId: engine.id, machineName: "engine", source: "epic", any: false });
    s.tasks.setRunOn(task.id, studio.id, "user");
    expect(where()).toMatchObject({ machineId: studio.id, source: "task" });
    s.tasks.setRunOn(task.id, null, "user");
    s.tasks.setRunOn(epic.id, null, "user");
    expect(where()).toMatchObject({ source: "project", any: true });
  });

  it("keeps a task pinned to its machine inside an epic on Any machine", () => {
    const { s, project, add, make } = cloud();
    const engine = add("engine");
    const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic", actor: "u" });
    const pinned = make("Pinned", epic.id);
    s.tasks.setRunOn(pinned.id, engine.id, "user");
    s.tasks.setRunOn(epic.id, "any", "user");
    expect(taskRunsOn(s, pinned.id)).toMatchObject({ machineId: engine.id, source: "task", any: false });
    expect(taskRunsOn(s, make("Other", epic.id).id)).toMatchObject({ source: "epic", any: true });
  });

  it("runs on the board's pick while it stands, and on none once its machine is gone", () => {
    const { s, add, make } = cloud();
    const engine = add("engine");
    const task = make("Work");
    s.tasks.setRunOn(task.id, "any", "user");
    s.machinePicks.picked(task.id, { id: engine.id, name: "engine" }, "the most free slots");
    expect(taskRunsOn(s, task.id)).toMatchObject({
      machineId: engine.id,
      machineName: "engine",
      any: true,
      picked: { reason: "the most free slots" },
    });
    s.fleet.remove(engine.id);
    expect(taskRunsOn(s, task.id)).toMatchObject({ machineId: null, any: true, picked: null });
  });

  it("logs a choice of Any machine, and gives an epic no 'this machine'", () => {
    const { s, project, make } = cloud();
    const task = make("Work");
    s.tasks.setRunOn(task.id, "any", "user");
    expect(s.tasks.detail(task.id).events.at(-1)).toMatchObject({ type: "run_on", payload: { machine: "any" } });
    const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic", actor: "u" });
    expect(codeOf(() => s.tasks.setRunOn(epic.id, RUN_HERE, "user"))).toBe("VALIDATION");
  });
});

describe("on a board at home", () => {
  it("has no epic machine and no Any machine", () => {
    const { s, project, engine, task } = setup();
    const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic", actor: "u" });
    expect(codeOf(() => s.tasks.setRunOn(epic.id, engine.id, "user"))).toBe("VALIDATION");
    expect(codeOf(() => s.tasks.setRunOn(task.id, "any", "user"))).toBe("VALIDATION");
    expect(codeOf(() => s.projects.update(project.id, { runOn: "any" }))).toBe("VALIDATION");
    expect(taskRunsOn(s, task.id)).toMatchObject({ machineId: null, source: "board", any: false });
  });

  it("lets no epic steer its tasks: one made from a pinned task drops its machine, and an older one's is ignored", () => {
    const { h, s, project, engine } = setup();
    const pinned = s.tasks.create({ projectId: project.id, title: "Pinned", actor: "u" });
    s.tasks.setRunOn(pinned.id, engine.id, "user");
    expect(s.tasks.makeEpic(pinned.id, "user")).toBeNull();
    expect(s.tasks.summary(pinned.id)).toMatchObject({ kind: "epic", runOn: null });

    // An epic made so before this, still holding the machine of the task it was.
    const repos = createRepos(h.db);
    repos.tasks.update({ ...repos.tasks.get(pinned.id)!, runOn: engine.id });
    const task = s.tasks.create({ projectId: project.id, title: "In it", epicId: pinned.id, actor: "u" });
    expect(taskRunsOn(s, task.id)).toMatchObject({ machineId: null, source: "board" });
    expect(s.tasks.summary(task.id).epicRunOn).toBeUndefined();
  });
});
