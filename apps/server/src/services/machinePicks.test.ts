import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANY_MACHINE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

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
});
