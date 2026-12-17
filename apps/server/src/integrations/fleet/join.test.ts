import { randomUUID } from "node:crypto";
import { MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";

// What a credential made by a join code lets a machine do once it connects (ADR 0031), without a socket: the same calls
// connections.ts makes. Over real sockets, outward.test.ts.

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

function setup() {
  const h = createTestHarness();
  const { fleet } = h.integrations;
  const { joinCodes, devices } = h.services;
  const descriptorOf = (instanceId: string, name: string) =>
    ({ instanceId, name, protocolVersion: MACHINE_PROTOCOL_VERSION }) as MachineDescriptor;
  const swap = (instanceId: string, name = "engine") => {
    const code = joinCodes.create();
    const { device } = joinCodes.take({ code: code.code, machine: { instanceId, name } }, null);
    return { id: code.id, device };
  };
  const connect = (device: { id: string; name: string }, instanceId: string, name = "engine") => {
    fleet.admit(device, descriptorOf(instanceId, name));
    fleet.joined(device, descriptorOf(instanceId, name));
    return h.services.fleet.byInstance(instanceId)!;
  };
  /** The machines' credentials, without the one the harness signs its own requests with. */
  const runners = () => devices.list().filter((d) => d.kind === "runner");
  return { h, swap, connect, joinCodes, devices, runners };
}

describe("a machine that joined with a code", () => {
  it("is new under its own name the first time, and the window hears who it is", () => {
    const { swap, connect, joinCodes } = setup();
    const engine = randomUUID();
    const { id, device } = swap(engine);
    const machine = connect(device, engine);
    expect(machine).toMatchObject({ name: "engine", routes: [{ kind: "socket", deviceId: device.id }] });
    expect(joinCodes.get(id)).toMatchObject({
      state: "joined",
      machine: { id: machine.id, name: "engine", again: false },
    });
  });

  it("keeps its name, prefix, note and tasks when it joins again, and its old credential until it has", () => {
    const { h, swap, connect, joinCodes, devices } = setup();
    const engine = randomUUID();
    const first = swap(engine);
    const before = connect(first.device, engine);
    h.services.fleet.update(before.id, { name: "Big engine", prefix: "B", note: "strong GPU" });
    const { id: projectId } = h.services.projects.create({ title: "Errands" });
    const task = asOwner(() => h.services.tasks.create({ projectId, title: "Held", plan: PLAN }));
    asOwner(() => h.services.holds.place(task.id, before.id, "user"));

    // The name it has now is no matter: the install is what counts.
    const unused = swap(engine, "renamed");
    const again = swap(engine, "renamed");
    expect(again.device.name).toBe("Big engine");
    expect(devices.active(first.device.id)).toBe(true);
    // It drops and comes back with the old one meanwhile, which takes nothing from the new one.
    connect(first.device, engine);
    expect([first, unused, again].map((s) => devices.active(s.device.id))).toEqual([true, true, true]);

    const after = connect(again.device, engine, "renamed");
    expect(after).toMatchObject({ id: before.id, name: "Big engine", prefix: "B", note: "strong GPU" });
    expect(after.routes).toEqual([{ kind: "socket", deviceId: again.device.id }]);
    expect([first, unused, again].map((s) => devices.active(s.device.id))).toEqual([false, false, true]);
    expect(joinCodes.get(again.id).machine).toEqual({ id: before.id, name: "Big engine", again: true });
    expect(h.services.fleet.list()).toHaveLength(1);
    expect(h.services.holds.forMachine(before.id).map((hold) => hold.taskId)).toEqual([task.id]);
  });

  it("starts over at Ask when it joins again: trust is on the credential, not the machine (ADR 0046)", () => {
    const { h, swap, connect } = setup();
    const engine = randomUUID();
    const first = connect(swap(engine).device, engine);
    h.services.machineTrust.set(first.id, "full");
    expect(h.services.machineTrust.of(h.services.fleet.get(first.id)).level).toBe("full");
    const again = connect(swap(engine).device, engine);
    expect(again.id).toBe(first.id);
    expect(h.services.machineTrust.of(again)).toMatchObject({ level: "ask", thisComputer: false });
  });

  it("is another machine when only its name is the same", () => {
    const { swap, connect, devices } = setup();
    const [old, fresh] = [randomUUID(), randomUUID()];
    const first = swap(old);
    const engine = connect(first.device, old);
    const second = swap(fresh);
    const other = connect(second.device, fresh);
    expect(other.id).not.toBe(engine.id);
    expect(other.name).toBe("engine 2");
    expect(devices.active(first.device.id)).toBe(true);
  });

  it("gets a free name when another took its own between the code and the connection", () => {
    const { swap, connect, runners } = setup();
    const [a, b] = [randomUUID(), randomUUID()];
    const [first, second] = [swap(a), swap(b)];
    expect([first.device.name, second.device.name]).toEqual(["engine", "engine"]);
    connect(first.device, a);
    expect(connect(second.device, b).name).toBe("engine 2");
    expect(runners().map((d) => d.name)).toEqual(["engine", "engine 2"]);
  });

  it("can't lend its credential to another machine", () => {
    const { h, swap, connect } = setup();
    const { device } = swap(randomUUID());
    expect(() => connect(device, randomUUID())).toThrow("made for another machine");
    expect(h.services.fleet.list()).toEqual([]);
  });

  it("isn't replaced by a credential made by hand while its own is good", () => {
    const { swap, connect, devices } = setup();
    const engine = randomUUID();
    const { device } = swap(engine);
    connect(device, engine);
    const { device: piped } = devices.add({ kind: "runner", name: "engine" });
    expect(() => connect(piped, engine)).toThrow("Revoke that one first");
    devices.revoke(device.id);
    expect(connect(piped, engine).routes).toEqual([{ kind: "socket", deviceId: piped.id }]);
  });

  it("leaves a credential its ten minutes when the board refuses the machine, at home too", () => {
    const { swap, connect, devices } = setup();
    const engine = randomUUID();
    connect(swap(engine).device, engine);
    const { device } = devices.add({ kind: "runner", name: "laptop" });
    expect(() => connect(device, engine)).toThrow("Revoke that one first");
    expect(devices.list().find((d) => d.id === device.id)).toMatchObject({ expiresAt: expect.any(String) });
    connect(device, randomUUID(), "laptop");
    expect(devices.list().find((d) => d.id === device.id)).toMatchObject({ expiresAt: null });
  });

  it("takes the place of a credential made by hand", () => {
    const { swap, connect, devices } = setup();
    const engine = randomUUID();
    const { device: piped } = devices.add({ kind: "runner", name: "engine" });
    const { id } = connect(piped, engine);
    expect(connect(swap(engine).device, engine).id).toBe(id);
    expect(devices.active(piped.id)).toBe(false);
  });

  it("can't come back with a credential it never used once the board has removed it", async () => {
    const { h, swap, connect, devices, runners } = setup();
    const engine = randomUUID();
    const machine = connect(swap(engine).device, engine);
    const unused = swap(engine);
    await h.integrations.fleet.remove(machine.id);
    expect(devices.active(unused.device.id)).toBe(false);
    expect(runners()).toEqual([]);
  });
});
