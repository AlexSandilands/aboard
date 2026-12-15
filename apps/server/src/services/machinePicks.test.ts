import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANY_MACHINE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { taskRunsOn } from "./runOn.ts";

// What a pick and its go-ahead keep across a restart of the cloud server (docs/features/fleet.md#any-machine): both are in
// the board's database, so the board answers a machine's question after a restart as it would have before.

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const ROUTES = [{ kind: "direct" as const, url: "http://100.101.102.103:4318" }];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function cloud(dbPath: string) {
  return createTestHarness({ role: "cortex", dbPath });
}

describe("a machine pick across a restart", () => {
  it("keeps the pick, answers the go-ahead after it, and still re-picks a machine that never asked", () => {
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
      const sent = s.holds.prepare(task.id, machine.id, null);
      expect(sent.goAhead).toBe(true);
      s.holds.confirm(task.id, machine.id, sent.state, 0, "user");
    }
    expect(s.machinePicks.goAhead(first!.id, engine.id)).toEqual({ given: true });
    before.db.close();

    const after = cloud(dbPath);
    const t = after.services;
    // Both hand-overs came about before the restart: their picks stand.
    expect(t.machinePicks.recover()).toEqual([]);
    // engine had its go-ahead: asked again (its answer lost in the restart), the same.
    expect(t.machinePicks.goAhead(first!.id, engine.id)).toEqual({ given: true });
    expect(t.machinePicks.standing(first!.id)).toMatchObject({
      machineId: engine.id,
      reason: "the most free slots (2)",
    });
    // devbox never asked: it drops out, and its task goes back to be picked again with Sail still on.
    expect(t.disconnects.disconnected(devbox.id)).toBe(true);
    expect(t.holds.get(second!.id)).toBeNull();
    expect(t.tasks.summary(second!.id).sail).toBe(true);
    expect(t.machinePicks.goAhead(second!.id, devbox.id)).toMatchObject({ given: false });
    // engine's task, started there, stays (ADR 0028).
    expect(t.disconnects.disconnected(engine.id)).toBe(true);
    expect(t.holds.get(first!.id)).toMatchObject({ machineId: engine.id });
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
    // Picked and sent, and the board restarts before engine's answer comes back: no hold.
    s.machinePicks.picked(task.id, engine, "the most free slots (2)");
    s.holds.prepare(task.id, engine.id, null);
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

  it("forgets that a machine lost the task before its go-ahead once it holds it again, or is replaced", () => {
    const h = cloud(":memory:");
    const s = h.services;
    const repos = createRepos(h.db);
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
    const task = asOwner(() => {
      const created = s.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN });
      s.tasks.setRunOn(created.id, ANY_MACHINE, "user");
      return created;
    });
    const handTo = (machineId: string) => {
      const sent = s.holds.prepare(task.id, machineId, null);
      s.holds.confirm(task.id, machineId, sent.state, 0, "user");
    };
    s.machinePicks.picked(task.id, engine, "the most free slots (2)");
    handTo(engine.id);
    s.disconnects.disconnected(engine.id);
    expect(s.machinePicks.get(task.id)?.dropped).toEqual([engine.id]);
    // Its copy is gone; the user pins the task to engine and it goes there, not picked.
    repos.holds.deleteLost(task.id, engine.id);
    asOwner(() => s.tasks.setRunOn(task.id, engine.id, "user"));
    s.disconnects.reconnected(engine.id);
    handTo(engine.id);
    // A later loss there is waited for, as one with an agent that may be at work.
    expect(s.machinePicks.get(task.id)?.dropped).toEqual([]);
    expect(s.machinePicks.lostBeforeGoAhead(task.id, engine.id)).toBe(false);

    // A machine whose install was replaced keeps what the board knows of it under its new id.
    repos.machinePicks.put({ ...s.machinePicks.get(task.id)!, dropped: [engine.id, "other"] });
    const fresh = s.fleet.add({ instanceId: randomUUID(), name: "engine-new", routes: ROUTES });
    repos.fleet.give(engine.id, fresh.id);
    expect(s.machinePicks.get(task.id)?.dropped).toEqual([fresh.id, "other"]);
    h.db.close();
  });
});
