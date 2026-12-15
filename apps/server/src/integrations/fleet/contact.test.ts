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
    services.fleet.add({ instanceId: `i-${n}`, name, routes: [{ kind: "direct", url: `http://100.64.0.${n}:4318` }] });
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

  it("turns Sail off on the machine too, when it takes the edits that waited for it", () => {
    const { services, add, held } = setup();
    const engine = add("engine", 1);
    const id = held(engine.id, "Flagged", { sail: true });
    services.disconnects.disconnected(engine.id);
    expect(services.holds.pendingEdits(engine.id)).toMatchObject([
      { taskId: id, op: "tasks.update", args: [id, { sail: false }, "board"] },
    ]);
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

  it("keeps a flag the user dismissed away until the machine is lost again", () => {
    const { services, contact, add, pass, held } = setup();
    const engine = add("engine", 1);
    const id = held(engine.id, "Flagged");
    pass(DISCONNECT_AFTER_MS);
    services.attention.dismiss(id, `machine:${engine.id}`, "user");
    expect(services.tasks.summary(id).attention).toEqual([]);
    contact.heard(engine.id);
    pass(DISCONNECT_AFTER_MS);
    expect(services.tasks.summary(id).attention).toHaveLength(1);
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

describe("how much of the day a machine is online (ADR 0039)", () => {
  const uptime = (h: ReturnType<typeof setup>, machineId: string) =>
    h.db
      .prepare(
        "SELECT day, online_ms AS onlineMs, watched_ms AS watchedMs FROM machine_uptime WHERE machine_id = ? ORDER BY day",
      )
      .all(machineId);

  it("counts the time the board watched, and the part each machine was heard from", () => {
    const h = setup();
    const { contact, add, pass } = h;
    const engine = add("engine", 1);
    const laptop = add("laptop", 2);
    // An hour: the engine heard every minute, the laptop only in the first quarter of it.
    for (let minute = 0; minute < 60; minute++) {
      contact.heard(engine.id);
      if (minute < 15) contact.heard(laptop.id);
      pass(MINUTE);
    }
    contact.stop();
    const [eng] = uptime(h, engine.id);
    const [lap] = uptime(h, laptop.id);
    expect(eng).toEqual({ day: "2026-01-05", onlineMs: 60 * MINUTE, watchedMs: 60 * MINUTE });
    expect(lap!.watchedMs).toBe(60 * MINUTE);
    // Its last word, at minute 14, counts for two heartbeats and a bit after it: to 16:30.
    expect(lap!.onlineMs).toBe(16.5 * MINUTE);
  });

  it("leaves out the time the board itself was away", () => {
    const h = setup();
    const { contact, add, pass, clock } = h;
    const engine = add("engine", 1);
    pass(5 * MINUTE);
    // The board's computer slept for two hours.
    clock.now += 120 * MINUTE;
    contact.look();
    pass(5 * MINUTE);
    contact.stop();
    expect(uptime(h, engine.id)).toEqual([{ day: "2026-01-05", onlineMs: 0, watchedMs: 10 * MINUTE }]);
  });

  it("makes a machine often offline once it was off on two of its last three days, and always on before", () => {
    const { services, add } = setup();
    const engine = add("engine", 1);
    const laptop = add("laptop", 2);
    const day = (date: string, online: ReadonlyMap<string, number>) =>
      services.fleet.noteUptime(online, 24 * 60 * MINUTE, new Date(`${date}T23:59:00.000Z`));
    const at = new Date("2026-01-05T08:00:00.000Z");
    expect([services.fleet.alwaysOn(engine.id, at), services.fleet.alwaysOn(laptop.id, at)]).toEqual([true, true]);
    for (const date of ["2026-01-02", "2026-01-03", "2026-01-04"]) {
      day(
        date,
        new Map([
          [engine.id, 24 * 60 * MINUTE],
          [laptop.id, 9 * 60 * MINUTE],
        ]),
      );
    }
    expect([services.fleet.alwaysOn(engine.id, at), services.fleet.alwaysOn(laptop.id, at)]).toEqual([true, false]);
  });
});
