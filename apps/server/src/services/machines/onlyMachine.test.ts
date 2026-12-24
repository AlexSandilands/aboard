import { randomUUID } from "node:crypto";
import { ANY_MACHINE, RUN_HERE } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { taskRunsOn } from "./runOn.ts";

// With one machine connected, projects run there without anyone choosing, and stay there when a second joins
// (docs/features/fleet.md#choosing-the-machine).

function setup() {
  const h = createTestHarness();
  const s = h.services;
  // The server's list of machines places the projects after each change (boards/boardMachines.ts).
  const join = (name: string) => {
    const { id } = s.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
    s.projects.followOnlyMachine();
    return id;
  };
  const leave = (id: string) => {
    s.fleet.remove(id);
    s.projects.followOnlyMachine();
  };
  const make = (title: string) => s.projects.create({ title, repository: `github.com/acme/${title.toLowerCase()}` }).id;
  const runOn = (id: string) => s.projects.get(id).runOn;
  const planned = (projectId: string) =>
    asOwner(() =>
      s.tasks.create({ projectId, title: "Ship", plan: { phases: [{ title: "P", steps: [{ title: "S" }] }] } }),
    ).id;
  return { s, join, leave, make, runOn, planned };
}

describe("the only connected machine", () => {
  it("is nobody's with no machine, then every project's once one joins, made before or after", () => {
    const { s, join, make, runOn, planned } = setup();
    const before = make("Before");
    const task = planned(before);
    expect(runOn(before)).toBeNull();
    expect(taskRunsOn(s, task).machineId).toBeNull();
    const engine = join("engine");
    expect(runOn(before)).toBe(engine);
    expect(taskRunsOn(s, task)).toMatchObject({ machineId: engine, source: "project" });
    expect(runOn(make("After"))).toBe(engine);
  });

  it("keeps the owner's yes to a task that waited for a machine", () => {
    const { s, join, make, planned } = setup();
    const task = planned(make("App"));
    expect(s.tasks.summary(task).gate).toMatchObject({ needed: false, approval: { how: "own" } });
    join("engine");
    expect(s.tasks.summary(task).gate).toMatchObject({ needed: false, approval: { how: "own" } });
  });

  it("moves nothing when a second joins, and chooses nothing for a project made then", () => {
    const { s, join, make, runOn } = setup();
    const app = make("App");
    const engine = join("engine");
    const studio = join("studio");
    expect(runOn(app)).toBe(engine);
    const later = make("Later");
    expect(runOn(later)).toBeNull();
    expect(s.projects.update(app, { runOn: studio }).runOn).toBe(studio);
  });

  it("takes the projects of one that left, and those with no choice", () => {
    const { s, join, leave, make, runOn } = setup();
    const engine = join("engine");
    const studio = join("studio");
    const [onStudio, onNone, anywhere] = [make("Studio"), make("None"), make("Any")];
    s.projects.update(onStudio, { runOn: studio });
    s.projects.update(anywhere, { runOn: ANY_MACHINE });
    leave(studio);
    expect([runOn(onStudio), runOn(onNone), runOn(anywhere)]).toEqual([engine, engine, ANY_MACHINE]);
  });

  it("leaves a task set to stay on the board, a project in a folder on a machine, and one with no repository", () => {
    const { s, join, leave, make, runOn, planned } = setup();
    const kept = planned(make("App"));
    s.tasks.setRunOn(kept, RUN_HERE, "user");
    const general = s.projects.general().id;
    const engine = join("engine");
    const studio = join("studio");
    const notes = s.projects.create({ title: "Notes", onMachine: { machineId: studio, folder: "/notes" } }).id;
    leave(studio);
    expect(taskRunsOn(s, kept)).toMatchObject({ machineId: null, source: "task" });
    expect(runOn(notes)).toBe(studio);
    expect(runOn(general)).toBeNull();
    // Given a repository, it runs where the others do.
    expect(s.projects.update(notes, { repository: "github.com/acme/notes" }).runOn).toBe(engine);
  });

  it("takes the projects of a backup from before it was connected", () => {
    const { s, join, make, runOn } = setup();
    const app = make("App");
    const dump = s.backup.dump();
    const engine = join("engine");
    s.backup.restoreBoard(dump, { attachmentsFrom: null });
    expect(runOn(app)).toBe(engine);
  });

  it("takes a project that comes back with one of its tasks from such a backup", () => {
    const { s, join, make, runOn, planned } = setup();
    const app = make("App");
    const task = planned(app);
    const dump = s.backup.dump();
    s.projects.delete(app);
    const engine = join("engine");
    asOwner(() => s.backup.restoreTask(dump, s.backup.diff(dump).tasks[0]!.number, { actor: "user" }));
    expect(runOn(app)).toBe(engine);
    expect(taskRunsOn(s, task)).toMatchObject({ machineId: engine, source: "project" });
    expect(s.tasks.summary(task).gate).toMatchObject({ needed: false, approval: { how: "own" } });
  });
});
