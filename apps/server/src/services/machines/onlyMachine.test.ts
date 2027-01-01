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
  it("gets every project without a choice, as it joins and as another leaves, and nothing that has one", () => {
    const { s, join, leave, make, runOn, planned } = setup();
    const before = make("Before");
    const [task, here] = [planned(before), planned(before)];
    s.tasks.setRunOn(here, RUN_HERE, "user");
    const general = s.projects.general().id;
    expect([runOn(before), taskRunsOn(s, task).machineId]).toEqual([null, null]);
    const engine = join("engine");
    expect([runOn(before), runOn(make("After"))]).toEqual([engine, engine]);
    expect(taskRunsOn(s, task)).toMatchObject({ machineId: engine, source: "project" });
    // The owner's yes, given while the task had no machine, stands.
    expect(s.tasks.summary(task).gate).toMatchObject({ needed: false, approval: { how: "own" } });

    const studio = join("studio");
    const [onStudio, onNone, anywhere] = [make("Studio"), make("None"), make("Any")];
    s.projects.update(onStudio, { runOn: studio });
    s.projects.update(anywhere, { runOn: ANY_MACHINE });
    const notes = s.projects.create({ title: "Notes", onMachine: { machineId: studio, folder: "/notes" } }).id;
    leave(studio);
    expect([runOn(onStudio), runOn(onNone), runOn(anywhere)]).toEqual([engine, engine, ANY_MACHINE]);
    // Left alone: a task set to stay on the board, a folder on the machine that left, a project with no repository.
    expect(taskRunsOn(s, here)).toMatchObject({ machineId: null, source: "task" });
    expect([runOn(notes), runOn(general)]).toEqual([studio, null]);
    // Given a repository, it runs where the others do.
    expect(s.projects.update(notes, { repository: "github.com/acme/notes" }).runOn).toBe(engine);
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
});
