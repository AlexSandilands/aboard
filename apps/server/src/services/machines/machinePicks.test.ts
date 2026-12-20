import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANY_MACHINE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { taskRunsOn } from "./runOn.ts";

// What a pick keeps across a restart of the cloud server (docs/features/fleet.md#any-machine): it is in the board's
// database, so the task's machine is the same after a restart as before.

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const ROUTES = [{ kind: "socket" as const, deviceId: "device-1" }];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cloud(dbPath: string) {
  return createTestHarness({ role: "cortex", dbPath });
}

describe("a machine pick across a restart", () => {
  it("keeps the pick, and the task stays with its machine when that drops out, as it was sent its start", () => {
    const dir = mkdtempSync(join(tmpdir(), "machine-picks-"));
    dirs.push(dir);
    const dbPath = join(dir, "data.sqlite");
    const before = cloud(dbPath);
    const s = before.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
    const devbox = s.fleet.add({ instanceId: randomUUID(), name: "devbox", routes: ROUTES });
    const [first, second] = ["First", "Second"].map((title) =>
      asOwner(() => {
        const task = s.tasks.create({ projectId: project.id, title, plan: PLAN });
        s.tasks.setRunOn(task.id, ANY_MACHINE, "user");
        s.tasks.update(task.id, { sail: true }, "user");
        return task;
      }),
    );
    for (const [task, machine] of [
      [first!, engine],
      [second!, devbox],
    ] as const) {
      s.machinePicks.picked(task.id, machine, "the most free slots (2)");
      s.holds.place(task.id, machine.id, "user");
    }
    before.db.close();

    const after = cloud(dbPath);
    const t = after.services;
    // Both hand-overs came about before the restart: their picks stand.
    expect(t.machinePicks.recover()).toEqual([]);
    expect(t.machinePicks.standing(first!.id)).toMatchObject({
      machineId: engine.id,
      reason: "the most free slots (2)",
    });
    // Each was sent its start with the pick, so its agent may be at work there: it stays, flagged, with Sail off
    // (ADR 0028), and isn't picked again.
    expect(t.disconnects.disconnected(devbox.id)).toBe(true);
    expect(t.holds.get(second!.id)).toMatchObject({ machineId: devbox.id });
    expect(t.tasks.summary(second!.id).sail).toBe(false);
    expect(t.machinePicks.standing(second!.id)?.machineId).toBe(devbox.id);
    after.db.close();
  });

  it("lets go of a pick whose hand-over a restart cut short, so the task is picked again", () => {
    const dir = mkdtempSync(join(tmpdir(), "machine-picks-"));
    dirs.push(dir);
    const dbPath = join(dir, "data.sqlite");
    const before = cloud(dbPath);
    const s = before.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
    const task = asOwner(() => {
      const created = s.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN });
      s.tasks.setRunOn(created.id, ANY_MACHINE, "user");
      s.tasks.update(created.id, { sail: true }, "user");
      return created;
    });
    // Picked, and the board restarts before the hand-over records the hold.
    s.machinePicks.picked(task.id, engine, "the most free slots (2)");
    expect(taskRunsOn(s, task.id).machineId).toBe(engine.id);
    before.db.close();

    const after = cloud(dbPath);
    const t = after.services;
    expect(t.machinePicks.recover()).toEqual([task.id]);
    expect(t.machinePicks.standing(task.id)).toBeNull();
    // Not kept on engine, which may never come back: the next start picks again.
    expect(taskRunsOn(t, task.id)).toMatchObject({ any: true, machineId: null, picked: null });
    expect(t.tasks.summary(task.id).sail).toBe(true);
    expect(t.machinePicks.recover()).toEqual([]);
    after.db.close();
  });
});
