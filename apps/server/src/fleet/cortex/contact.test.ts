import { DISCONNECT_AFTER_MS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createMachineContact } from "./contact.ts";

// When a machine counts as disconnected, and what the board does then (docs/features/fleet.md#disconnected-machines).

const MINUTE = 60_000;
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

function setup() {
  const clock = { now: Date.parse("2026-01-05T10:00:00.000Z") };
  const h = createTestHarness({ integrations: { now: () => new Date(clock.now) } });
  const { services } = h;
  const contact = createMachineContact({ services: () => services, now: () => clock.now, log: { warn: () => {} } });
  const add = (name: string, n: number) =>
    services.fleet.add({ instanceId: `i-${n}`, name, routes: [{ kind: "socket", deviceId: `device-${n}` }] });
  /** Time going by as it does while the board runs: with a look every 15 seconds. */
  const pass = (ms: number) => {
    for (let gone = 0; gone < ms; gone += 15_000) {
      clock.now += 15_000;
      contact.look();
    }
  };
  const project = services.projects.create({ title: "App" });
  const held = (machineId: string, title: string, input: { sail?: boolean } = {}) => {
    const task = services.tasks.create({ projectId: project.id, title, plan: PLAN, ...input });
    h.db
      .prepare("INSERT INTO task_holds (task_id, machine_id, held_at, after_log_id) VALUES (?, ?, ?, 0)")
      .run(task.id, machineId, new Date(clock.now).toISOString());
    return task.id;
  };
  const logged = (id: string, type: string) => services.tasks.detail(id).events.filter((e) => e.type === type);
  return { ...h, clock, contact, add, pass, held, logged };
}

describe("a machine that goes quiet", () => {
  it("is disconnected after five minutes without contact, and not before", () => {
    const { services, contact, add, pass } = setup();
    const machine = add("engine", 1);
    const gone = () => services.fleet.get(machine.id).disconnectedAt;

    pass(DISCONNECT_AFTER_MS - 15_000);
    expect(gone()).toBeNull();
    contact.heard(machine.id);
    pass(DISCONNECT_AFTER_MS - 15_000);
    expect(gone()).toBeNull();
    pass(15_000);
    expect(gone()).toBe("2026-01-05T10:09:45.000Z");
  });

  it("needs the user on each unfinished task it holds, with Sail off and the Logbook saying why", () => {
    const { services, add, pass, held, logged } = setup();
    const engine = add("engine", 1);
    const studio = add("studio", 2);
    const flagged = held(engine.id, "Flagged", { sail: true });
    const plain = held(engine.id, "Plain");
    const finished = held(engine.id, "Finished", { sail: true });
    services.tasks.move(finished, { status: "done" }, "user");
    pass(MINUTE);
    const elsewhere = held(studio.id, "Elsewhere", { sail: true });
    const here = services.tasks.create({ projectId: services.projects.list()[0]!.id, title: "Here", sail: true }).id;

    services.disconnects.disconnected(engine.id);
    expect(services.tasks.summary(flagged)).toMatchObject({
      sail: false,
      hold: { machineName: "engine", disconnectedAt: expect.any(String) },
      attention: [{ kind: "machine_disconnected", message: "engine is disconnected", key: `machine:${engine.id}` }],
    });
    expect(logged(flagged, "machine_disconnected")).toMatchObject([
      { actor: "board", payload: { machine: "engine", sailOff: true } },
    ]);
    // Nothing to turn off: it stays as it was set.
    expect(services.tasks.summary(plain).sail).toBeNull();
    expect(services.tasks.summary(plain).attention).toHaveLength(1);
    expect(logged(plain, "machine_disconnected")).toMatchObject([{ payload: { sailOff: false } }]);
    for (const id of [finished, elsewhere, here]) {
      expect(services.tasks.summary(id)).toMatchObject({ sail: true, attention: [] });
      expect(logged(id, "machine_disconnected")).toEqual([]);
    }
  });

  it("loses the flag once it is heard from again, and Sail stays off", () => {
    const { services, contact, add, pass, held, logged, events } = setup();
    const engine = add("engine", 1);
    const id = held(engine.id, "Flagged", { sail: true });
    pass(DISCONNECT_AFTER_MS);
    expect(services.tasks.summary(id).attention).toHaveLength(1);

    const before = events.length;
    contact.heard(engine.id);
    expect(services.tasks.summary(id)).toMatchObject({ sail: false, attention: [], hold: { disconnectedAt: null } });
    expect(logged(id, "machine_reconnected")).toMatchObject([{ payload: { machine: "engine" } }]);
    // Open boards hear of it.
    expect(events.slice(before).map((e) => e.type)).toContain("task.upserted");
    // Said once: the next answers say nothing.
    contact.heard(engine.id);
    expect(logged(id, "machine_reconnected")).toHaveLength(1);
  });

  it("gives every machine the whole time again after the board's computer slept", () => {
    const { services, clock, contact, add, pass } = setup();
    const machine = add("engine", 1);
    contact.heard(machine.id);
    pass(MINUTE);
    clock.now += 8 * 60 * MINUTE;
    contact.look();
    expect(services.fleet.get(machine.id).disconnectedAt).toBeNull();
    pass(DISCONNECT_AFTER_MS);
    expect(services.fleet.get(machine.id).disconnectedAt).not.toBeNull();
  });
});
