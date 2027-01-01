import { randomUUID } from "node:crypto";
import { RUN_HERE, type MachineRoute } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import { taskRunsOn } from "./runOn.ts";
import { createTestHarness } from "../../test/harness.ts";

// Where a task runs (fleet.md#choosing-the-machine): the task's choice, the project's default, and the lock.

const routes: MachineRoute[] = [{ kind: "socket" as const, deviceId: "device-1" }];

function setup() {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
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
});
