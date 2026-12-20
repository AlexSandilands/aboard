import { randomUUID } from "node:crypto";
import { MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { createJoinCodesService } from "../../services/machines/joinCodes.ts";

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

  it("keeps its name, prefix, note and tasks when it joins again once its old credential is revoked", () => {
    const { h, swap, connect, joinCodes, devices } = setup();
    const engine = randomUUID();
    const first = swap(engine);
    const before = connect(first.device, engine);
    h.services.fleet.update(before.id, { name: "Big engine", prefix: "B", note: "strong GPU" });
    const { id: projectId } = h.services.projects.create({ title: "Errands" });
    const task = asOwner(() => h.services.tasks.create({ projectId, title: "Held", plan: PLAN }));
    asOwner(() => h.services.holds.place(task.id, before.id, "user"));

    // While its credential works, a code can't take its place: the instance id is no secret (M1).
    expect(() => swap(engine, "renamed")).toThrow("its credential still works");
    devices.revoke(first.device.id);

    // The name it has now is no matter: the install is what counts.
    const unused = swap(engine, "renamed");
    const again = swap(engine, "renamed");
    expect(again.device.name).toBe("Big engine");
    const after = connect(again.device, engine, "renamed");
    expect(after).toMatchObject({ id: before.id, name: "Big engine", prefix: "B", note: "strong GPU" });
    expect(after.routes).toEqual([{ kind: "socket", deviceId: again.device.id }]);
    expect([unused, again].map((s) => devices.active(s.device.id))).toEqual([false, true]);
    expect(joinCodes.get(again.id).machine).toEqual({ id: before.id, name: "Big engine", again: true });
    expect(h.services.fleet.list()).toHaveLength(1);
    expect(h.services.holds.forMachine(before.id).map((hold) => hold.taskId)).toEqual([task.id]);
  });

  it("can't be displaced by a second code taken for the same new install before either connected (R7)", () => {
    const { h, swap, connect, devices } = setup();
    const engine = randomUUID();
    // Two codes swapped for one install the board doesn't know yet: neither proves any credential before it.
    const first = swap(engine);
    const second = swap(engine);
    const machine = connect(first.device, engine);
    expect(() => connect(second.device, engine)).toThrow("Revoke that one first");
    expect(devices.active(first.device.id)).toBe(true);
    expect(h.services.fleet.byInstance(engine)!.routes).toEqual([{ kind: "socket", deviceId: first.device.id }]);
    // Once the owner revokes the first, the second may take its place.
    devices.revoke(first.device.id);
    expect(connect(second.device, engine)).toMatchObject({ id: machine.id });
  });

  it("joins again while its credential works only when it shows that credential", () => {
    const { h, connect, joinCodes, devices } = setup();
    const engine = randomUUID();
    const code = joinCodes.create();
    const first = joinCodes.take({ code: code.code, machine: { instanceId: engine, name: "engine" } }, null);
    const machine = connect(first.device, engine);
    const take = (credential?: string) =>
      joinCodes.take(
        {
          code: joinCodes.create().code,
          machine: { instanceId: engine, name: "vm" },
          ...(credential ? { credential } : {}),
        },
        null,
      );
    expect(() => take()).toThrow("its credential still works");
    const { token: other } = devices.add({ kind: "runner", name: "laptop" });
    expect(() => take(other)).toThrow("its credential still works");
    const again = take(first.token);
    expect(connect(again.device, engine).id).toBe(machine.id);
    expect(devices.active(first.device.id)).toBe(false);
    expect(h.services.fleet.list()).toHaveLength(1);
  });

  it("still takes its own credential's place after ten newer codes, or a restart, between the join and connecting (R6)", () => {
    const { h, connect, joinCodes, devices } = setup();
    const engine = randomUUID();
    const first = joinCodes.take(
      { code: joinCodes.create().code, machine: { instanceId: engine, name: "engine" } },
      null,
    );
    const machine = connect(first.device, engine);
    const again = joinCodes.take(
      { code: joinCodes.create().code, machine: { instanceId: engine, name: "engine" }, credential: first.token },
      null,
    );
    // Ten more codes push the join out of the list the board remembers.
    for (let i = 0; i < 10; i++) joinCodes.create();
    // A restart forgets every code: a new list, on the same credentials.
    const restarted = createJoinCodesService({ now: () => new Date() }, { devices, fleet: h.services.fleet });
    expect(restarted.mayReplace(again.device.id, first.device.id)).toBe(true);
    expect(restarted.mayReplace(again.device.id, randomUUID())).toBe(false);
    expect(connect(again.device, engine).id).toBe(machine.id);
    expect(devices.active(first.device.id)).toBe(false);
  });

  it("starts over at Ask when it joins again: trust is on the credential, not the machine (ADR 0046)", () => {
    const { h, swap, connect } = setup();
    const engine = randomUUID();
    const first = connect(swap(engine).device, engine);
    h.services.machineTrust.set(first.id, "full");
    expect(h.services.machineTrust.of(h.services.fleet.get(first.id)).level).toBe("full");
    h.services.devices.revoke(first.routes[0]!.kind === "socket" ? first.routes[0]!.deviceId : "");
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

  it("takes the place of a credential made by hand, once that one is revoked", () => {
    const { swap, connect, devices } = setup();
    const engine = randomUUID();
    const { device: piped } = devices.add({ kind: "runner", name: "engine" });
    const { id } = connect(piped, engine);
    expect(() => swap(engine)).toThrow("its credential still works");
    devices.revoke(piped.id);
    expect(connect(swap(engine).device, engine).id).toBe(id);
  });

  it("can't come back with a credential it never used once the board has removed it", async () => {
    const { h, swap, connect, devices, runners } = setup();
    const engine = randomUUID();
    const used = swap(engine);
    const unused = swap(engine);
    const machine = connect(used.device, engine);
    await h.integrations.fleet.remove(machine.id);
    expect(devices.active(unused.device.id)).toBe(false);
    expect(runners()).toEqual([]);
  });
});

describe("this computer's runner, which a code can't become (M1)", () => {
  const LOCAL = { ...createTestHarness().config.signIn!, provider: { kind: "local" as const } };

  function cortex() {
    const own = randomUUID();
    // The credential the runner's connection file names, as localRunner.ts writes it.
    let ownDevice: string | null = null;
    const h = createTestHarness({
      role: "cortex",
      signIn: LOCAL,
      integrations: { cortexOwnRunner: () => own, cortexOwnRunnerDevice: () => ownDevice },
    });
    const { fleet } = h.integrations;
    const { joinCodes } = h.services;
    const d = (instanceId: string, name: string) =>
      ({ instanceId, name, protocolVersion: MACHINE_PROTOCOL_VERSION }) as MachineDescriptor;
    const join = (instanceId: string, name: string, thisComputer = false) => {
      const code = joinCodes.create({ thisComputer });
      const { device } = joinCodes.take({ code: code.code, machine: { instanceId, name } }, null);
      if (thisComputer) ownDevice = device.id;
      fleet.admit(device, d(instanceId, name));
      fleet.joined(device, d(instanceId, name));
      return device;
    };
    return { h, own, join };
  }

  it("refuses a code that names its instance id, and the real runner stays the owner", () => {
    const { h, own, join } = cortex();
    const real = join(own, "this computer", true);
    const here = h.services.fleet.byInstance(own)!;
    expect(h.services.machineTrust.of(here).level).toBe("self");

    // The id is in GET /api/fleet and the runner's unauthenticated /machine/descriptor.
    expect(() => join(own, "vm")).toThrow("this computer's runner");
    // Not even once its credential is gone: only Cortex's own in-process code joins as this computer.
    h.services.devices.revoke(real.id);
    expect(() => join(own, "vm")).toThrow("this computer's runner");
    expect(h.services.fleet.byInstance(own)!.routes).toEqual([{ kind: "socket", deviceId: real.id }]);
  });

  it("is self by its credential, not its instance id", () => {
    const { h, own, join } = cortex();
    join(own, "this computer", true);
    const here = h.services.fleet.byInstance(own)!;
    // A machine record that names the instance id with a credential that isn't the runner's own is a machine at Ask.
    const { device } = h.services.devices.add({ kind: "runner", name: "vm" });
    const spoofed = { ...here, routes: [{ kind: "socket" as const, deviceId: device.id }] };
    expect(h.services.machineTrust.of(spoofed)).toMatchObject({ level: "ask", thisComputer: false });
  });

  it("doesn't evict the real runner over and over: the impostor never gets in, and the runner's rejoin keeps its place (U-C2)", () => {
    const { h, own, join } = cortex();
    const first = join(own, "this computer", true);
    for (let i = 0; i < 3; i++) expect(() => join(own, "vm")).toThrow("this computer's runner");
    expect(h.services.devices.active(first.id)).toBe(true);
    // Its own rejoin (a lost connection file) replaces its credential, which is how localRunner.ts recovers.
    const second = join(own, "this computer", true);
    const here = h.services.fleet.byInstance(own)!;
    expect(here.routes).toEqual([{ kind: "socket", deviceId: second.id }]);
    expect(h.services.devices.active(first.id)).toBe(false);
    expect(h.services.machineTrust.of(here).level).toBe("self");
  });
});
