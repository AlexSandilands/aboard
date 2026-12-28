import { randomUUID } from "node:crypto";
import {
  isUnapproved,
  waitsToStart,
  type CallerTrust,
  type MachineTrust,
  type Requester,
  type TaskDetail,
  type TaskGate,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { notStartable } from "../../sail/capacity.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";
import { asRequester } from "../requester.ts";
import type { Services } from "../types.ts";

// How far the owner trusts each machine's agents (ADR 0046): on the machine's credential, read when a call it passes
// on comes in, and what each level does to the tasks those agents make.

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const LOCAL = {
  ...createTestHarness().config.signIn!,
  provider: { kind: "local" as const },
};

/** A machine that joined: a `runner` credential, and the machine whose connection names it. */
const addMachine = (services: Services, name = `engine ${randomUUID()}`, instanceId = randomUUID()) => {
  const { device } = services.devices.add({ kind: "runner", name });
  const routes = [{ kind: "socket" as const, deviceId: device.id }];
  return {
    ...services.fleet.add({ instanceId, name, routes }),
    deviceId: device.id,
  };
};

async function cloud(opts: { local?: boolean; ownRunner?: string } = {}) {
  // This computer's runner is the machine with its instance id whose credential its connection file names.
  const ownDevice = () =>
    h.services.fleet.byInstance(opts.ownRunner ?? "")?.routes.find((r) => r.kind === "socket")?.deviceId ?? null;
  const h = createTestHarness({
    role: "cortex",
    ...(opts.local ? { signIn: LOCAL } : {}),
    ...(opts.ownRunner
      ? { integrations: { cortexOwnRunner: () => opts.ownRunner!, cortexOwnRunnerDevice: ownDevice } }
      : {}),
  });
  const browser = opts.local ? null : await signInBrowser(h);
  const project = h.services.projects.create({
    title: "App",
    repository: "github.com/acme/app",
  });
  const gate = (id: string): TaskGate => h.services.tasks.summary(id).gate!;
  const asMachine = <T>(machineId: string, fn: () => T): T =>
    asRequester(h.services.machineTrust.requester(h.services.fleet.get(machineId)), fn);
  const make = (machineId: string, over: Record<string, unknown> = {}) =>
    asMachine(machineId, () =>
      h.services.tasks.create({
        projectId: project.id,
        title: "Work",
        plan,
        ...over,
      }),
    );
  const trust = (machineId: string, level: MachineTrust) => {
    const { before, deviceId } = h.services.machineTrust.set(machineId, level);
    h.services.approvals.trustWithdrawn(deviceId, level, "lowered");
    return before;
  };
  return { h, ...h, browser, project, gate, asMachine, make, trust };
}

describe("a machine's trust", () => {
  it("is Ask for a new machine, and on its credential: a new name changes nothing", async () => {
    const { services, trust } = await cloud();
    const engine = addMachine(services);
    expect(services.machineTrust.of(services.fleet.get(engine.id))).toEqual({
      level: "ask",
      deviceId: engine.deviceId,
      thisComputer: false,
    });
    trust(engine.id, "trusted");
    services.fleet.update(engine.id, { name: "Renamed" });
    expect(services.machineTrust.of(services.fleet.get(engine.id)).level).toBe("trusted");
    expect(services.devices.trustOf(engine.deviceId)).toBe("trusted");
  });

  it("is told apart by credential, never by name", async () => {
    const { services, trust } = await cloud();
    const [one, two] = [addMachine(services, "engine"), addMachine(services, "engine")];
    trust(one.id, "trusted");
    const requester = (id: string): Requester => services.machineTrust.requester(services.fleet.get(id));
    expect(requester(one.id)).toMatchObject({
      name: "engine",
      trust: { level: "trusted", deviceId: one.deviceId },
    });
    expect(requester(two.id)).toMatchObject({
      name: "engine",
      trust: { level: "ask", deviceId: two.deviceId },
    });
  });

  it("is Ask for a machine whose credential is gone", async () => {
    const { services, trust } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    services.devices.revoke(engine.deviceId);
    expect(services.machineTrust.of(services.fleet.get(engine.id))).toMatchObject({ level: "ask", deviceId: null });
    expect(() => services.machineTrust.set(engine.id, "full")).toThrow("has no credential");
  });

  it("is set on a machine's credential only", async () => {
    const { services } = await cloud();
    const connector = services.devices.add({
      kind: "connector",
      name: "Claude",
    }).device;
    expect(() => services.devices.setTrust(connector.id, "full")).toThrow("Only a machine's credential");
    expect(services.devices.trustOf(connector.id)).toBeNull();
  });

  it("is the owner's alone to set, signed in", async () => {
    const { h, services, browser } = await cloud();
    const engine = addMachine(services);
    const put = { method: "PUT", json: { trust: "full" } };
    expect((await h.request(`/api/fleet/${engine.id}/trust`, put)).status).toBe(403);
    expect(services.devices.trustOf(engine.deviceId)).toBe("ask");
    const res = await browser!.request(`/api/fleet/${engine.id}/trust`, put);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: engine.id,
      trust: "full",
      thisComputer: false,
    });
    const listed = (await (await browser!.request("/api/devices")).json()) as {
      devices: Array<{ id: string }>;
    };
    expect(listed.devices.find((d) => d.id === engine.deviceId)).toMatchObject({
      trust: "full",
    });
  });
});

describe("what a machine's agents make", () => {
  const cases: Array<[string, CallerTrust | "owner" | "client" | "automation", Partial<TaskGate>, string]> = [
    [
      "the owner",
      "owner",
      {
        needed: false,
        approval: expect.objectContaining({ how: "own" }) as never,
      },
      "planned",
    ],
    ["an Ask machine", "ask", { needed: true, approval: null }, "planned"],
    ["a Trusted machine", "trusted", { needed: false }, "backlog"],
    ["a machine with full trust", "full", { needed: false }, "planned"],
    ["an agent with a credential", "client", { needed: true, approval: null }, "planned"],
    ["an automation", "automation", { needed: true, approval: null }, "planned"],
  ];
  it.each(cases)("from %s", async (_, who, gate, status) => {
    const c = await cloud();
    const engine = addMachine(c.services);
    if (who === "trusted" || who === "full") c.trust(engine.id, who);
    const create = () => c.services.tasks.create({ projectId: c.project.id, title: "Work", plan });
    const task =
      who === "owner"
        ? asOwner(create)
        : who === "client" || who === "automation"
          ? asRequester({ kind: who, id: "x", name: "x" }, create)
          : c.asMachine(engine.id, create);
    expect(c.gate(task.id)).toMatchObject(gate);
    expect(task.status).toBe(status);
    expect(task.sail).toBeNull();
  });

  it("records which machine's trust approved it, at what level and with which credential", async () => {
    const { services, trust, make, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    const task = make(engine.id);
    expect(gate(task.id).approval).toMatchObject({
      how: "trusted",
      by: { kind: "runner", id: engine.id },
      trust: { machineId: engine.id, deviceId: engine.deviceId, level: "full" },
    });
  });

  it("from an email still waits, whoever made it", async () => {
    const { services, trust, make, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    expect(gate(make(engine.id, { cameFrom: "email" }).id).needed).toBe(true);
  });

  it("stays approved while the same machine writes it, and not when another does", async () => {
    const { services, trust, make, gate, asMachine } = await cloud();
    const [engine, other] = [addMachine(services), addMachine(services)];
    trust(engine.id, "trusted");
    trust(other.id, "trusted");
    const task = make(engine.id);
    asMachine(engine.id, () => services.tasks.update(task.id, { title: "Sharper" }, "agent"));
    expect(gate(task.id).needed).toBe(false);
    asMachine(other.id, () => services.tasks.update(task.id, { title: "Mine now" }, "agent"));
    expect(gate(task.id)).toMatchObject({ needed: true, approval: null });
  });

  it("from a Trusted machine waits in Backlog for the owner to move it to Planned", async () => {
    const { services, trust, make, asMachine, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "trusted");
    const task = make(engine.id, { status: "planned", sail: true });
    expect(task.status).toBe("backlog");
    expect(() => asMachine(engine.id, () => services.tasks.move(task.id, { status: "planned" }, "agent"))).toThrow(
      "go to Backlog, and the user moves them to Planned",
    );
    asOwner(() => services.tasks.move(task.id, { status: "planned", approving: gate(task.id).version! }, "user"));
    expect(notStartable(services.tasks.summary(task.id))).toBeNull();
  });

  it("from a Trusted machine starts nothing until the owner's go, whatever its status", async () => {
    const { services, trust, make, asMachine, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "trusted");
    const task = make(engine.id, { sail: true });
    // Its agent may take it past Planned, to In progress or Review with a PR: that is no go.
    asMachine(engine.id, () => services.tasks.move(task.id, { status: "review" }, "agent"));
    expect(gate(task.id)).toMatchObject({ needed: false, approval: { how: "trusted" } });
    expect(isUnapproved(services.tasks.summary(task.id))).toBe(true);
    expect(() => services.approvals.assertApproved(task.id)).toThrow(
      "nothing starts on it until the user moves it to Planned or starts it",
    );
    // An agent's flag isn't either.
    asMachine(engine.id, () => services.tasks.update(task.id, { sail: true }, "agent"));
    expect(isUnapproved(services.tasks.summary(task.id))).toBe(true);
    // The owner's move into Planned, having seen it as it is, is.
    asOwner(() => services.tasks.move(task.id, { status: "planned", approving: gate(task.id).version! }, "user"));
    expect(gate(task.id)).toMatchObject({ approval: { how: "planned" }, version: null });
    expect(notStartable(services.tasks.summary(task.id))).toBeNull();

    // So is the owner turning Sail on for one an agent took past Planned, where nothing merges it before; not in Backlog.
    const taken = make(engine.id);
    const flag = () => services.tasks.update(taken.id, { sail: true, approving: gate(taken.id).version! }, "user");
    asOwner(flag);
    expect(isUnapproved(services.tasks.summary(taken.id))).toBe(true);
    asMachine(engine.id, () => services.tasks.move(taken.id, { status: "review" }, "agent"));
    asOwner(flag);
    expect(gate(taken.id)).toMatchObject({ approval: { how: "sail" }, version: null });

    // So is the owner starting it.
    const started = make(engine.id);
    asOwner(() => services.approvals.start(started.id, { seen: gate(started.id).version! }));
    expect(gate(started.id).approval).toMatchObject({ how: "start" });
    expect(isUnapproved(services.tasks.summary(started.id))).toBe(false);

    // A Full trust machine's needs no go.
    trust(engine.id, "full");
    expect(isUnapproved(services.tasks.summary(make(engine.id).id))).toBe(false);
  });

  it("from a Trusted machine is moved to Planned by the owner only, not by another machine's agent", async () => {
    const { services, trust, make, asMachine, gate } = await cloud();
    const engine = addMachine(services);
    const other = addMachine(services);
    trust(engine.id, "trusted");
    trust(other.id, "full");
    const task = make(engine.id, { sail: true });
    expect(() => asMachine(other.id, () => services.tasks.move(task.id, { status: "planned" }, "agent"))).toThrow(
      "whose tasks go to Backlog: the user moves it to Planned",
    );
    // Nor by the owner's connector, before it has recorded their yes.
    const asApp = <T>(fn: () => T): T => asRequester({ kind: "connector", id: "app", name: "Claude" }, fn);
    expect(() => asApp(() => services.tasks.move(task.id, { status: "planned" }, "agent"))).toThrow(
      "tell them to drag it to Planned on the board",
    );
    expect(services.tasks.summary(task.id).status).toBe("backlog");
    // Other moves are anyone's, and the owner's into Planned is the go.
    asMachine(other.id, () => services.tasks.move(task.id, { status: "in_progress" }, "agent"));
    asOwner(() => services.tasks.move(task.id, { status: "backlog" }, "user"));
    asOwner(() => services.tasks.move(task.id, { status: "planned" }, "user"));
    expect(gate(task.id).needed).toBe(false);

    // A yes the connector records is the go too, and it may then move the task.
    const said = make(engine.id, { sail: true });
    asApp(() => services.approvals.approve(said.id, gate(said.id).version!));
    expect(gate(said.id)).toMatchObject({ approval: { how: "spoken" }, version: null });
    asApp(() => services.tasks.move(said.id, { status: "planned" }, "agent"));
    expect(services.tasks.summary(said.id).status).toBe("planned");
    expect(notStartable(services.tasks.summary(said.id))).toBeNull();
  });

  it("from a machine with full trust is Sail's once flagged, and never flagged by itself", async () => {
    const { services, trust, make } = await cloud();
    const engine = addMachine(services);
    const ask = addMachine(services);
    trust(engine.id, "full");
    const unflagged = make(engine.id);
    expect(notStartable(services.tasks.summary(unflagged.id))).toBe("its Sail flag isn't On");
    const flagged = make(engine.id, { sail: true });
    expect(notStartable(services.tasks.summary(flagged.id))).toBeNull();
    // An Ask machine's agent may flag its task: that approves nothing.
    const asked = make(ask.id, { sail: true });
    expect(notStartable(services.tasks.summary(asked.id))).toBe("it needs approval");
  });
});

describe("trust taken back", () => {
  it.each<[MachineTrust, MachineTrust, boolean]>([
    ["full", "ask", true],
    ["trusted", "ask", true],
    ["full", "trusted", true],
    ["trusted", "full", false],
  ])("from %s to %s cancels its approvals: %s", async (from, to, cancels) => {
    const { services, trust, make, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, from);
    const task = make(engine.id);
    trust(engine.id, to);
    expect(gate(task.id).needed).toBe(cancels);
  });

  it("holds a call let in before the level went down to the level now (M40)", async () => {
    const { services, trust, gate } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    // Who the call is was read as it came in, at Full.
    const caller = services.machineTrust.requester(services.fleet.get(engine.id));
    trust(engine.id, "ask");
    const project = services.projects.create({ title: "Late" });
    const task = asRequester(caller, () => services.tasks.create({ projectId: project.id, title: "During", plan }));
    expect(gate(task.id).needed).toBe(true);
  });

  it("places a call let in at Full and held to Trusted as Trusted: in Backlog, for the owner to move (R10)", async () => {
    const { services, trust } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    const caller = services.machineTrust.requester(services.fleet.get(engine.id));
    trust(engine.id, "trusted");
    const project = services.projects.create({ title: "Late" });
    const task = asRequester(caller, () => services.tasks.create({ projectId: project.id, title: "During", plan }));
    expect(services.tasks.summary(task.id).status).toBe("backlog");
    const planned = services.projects.create({ title: "Later" });
    const made = asRequester(caller, () =>
      services.tasks.create({ projectId: planned.id, title: "Moved", plan, status: "backlog" }),
    );
    expect(() => asRequester(caller, () => services.tasks.move(made.id, { status: "planned" }, "claude"))).toThrow(
      "go to Backlog",
    );
  });

  it("by revoking the credential cancels its approvals on what hasn't started, and approves nothing when raised", async () => {
    const { h, services, trust, make, gate, browser } = await cloud();
    const engine = addMachine(services);
    trust(engine.id, "full");
    const waiting = make(engine.id);
    const started = make(engine.id);
    asOwner(() => services.tasks.move(started.id, { status: "in_progress" }, "user"));
    const res = await browser!.request(`/api/devices/${engine.deviceId}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(204);
    expect(gate(waiting.id)).toMatchObject({ needed: true, approval: null });
    expect(gate(started.id).needed).toBe(false);
    expect(h.services.tasks.detail(waiting.id).events.at(-1)).toMatchObject({
      type: "approval_cancelled",
      payload: { reason: "revoked" },
    });

    // Lowered from the Cortex page, as the owner does it.
    const third = addMachine(services);
    trust(third.id, "full");
    const approved = make(third.id);
    const lowered = await browser!.request(`/api/fleet/${third.id}/trust`, {
      method: "PUT",
      json: { trust: "ask" },
    });
    expect(lowered.status).toBe(200);
    expect(gate(approved.id).needed).toBe(true);
    expect(h.services.tasks.detail(approved.id).events.at(-1)).toMatchObject({
      payload: { reason: "trust" },
    });

    // Removed from the Fleet, or replaced by a new credential: revoked all the same.
    const removed = addMachine(services);
    trust(removed.id, "full");
    const left = make(removed.id);
    const held = make(removed.id);
    asOwner(() => services.holds.place(held.id, removed.id, "user"));
    await h.integrations.fleet.remove(removed.id);
    expect(gate(left.id)).toMatchObject({ needed: true, approval: null });
    // What it held comes back to the board without the approval its trust gave.
    expect(services.holds.forMachine(removed.id)).toEqual([]);
    expect(gate(held.id)).toMatchObject({ needed: true, approval: null });

    // Raising another machine's trust leaves what waits waiting.
    const other = addMachine(services);
    const asked = make(other.id);
    trust(other.id, "full");
    expect(gate(asked.id).needed).toBe(true);
  });
});

describe("the owner approving by turning Sail on or moving to Planned", () => {
  it("approves what they saw, and Sail may then start it", async () => {
    const { services, make, gate } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id);
    const seen = gate(task.id).version!;
    asOwner(() => services.tasks.update(task.id, { sail: true, approving: seen }, "user"));
    expect(gate(task.id).approval).toMatchObject({ how: "sail" });
    expect(notStartable(services.tasks.summary(task.id))).toBeNull();
    expect(services.tasks.detail(task.id).events.at(-1)).toMatchObject({
      type: "approved",
      payload: { how: "sail" },
    });
  });

  it("approves from the board's routes, the version going with the flag or the move", async () => {
    const { services, make, gate, browser } = await cloud();
    const engine = addMachine(services);
    const [flag, move] = [make(engine.id), make(engine.id, { status: "backlog" })];
    const patched = await browser!.request(`/api/tasks/${flag.id}`, {
      method: "PATCH",
      json: { sail: true, approving: gate(flag.id).version },
    });
    expect(patched.status).toBe(200);
    expect(gate(flag.id).approval).toMatchObject({ how: "sail" });
    const moved = await browser!.request(`/api/tasks/${move.id}/move`, {
      method: "POST",
      json: { status: "planned", approving: gate(move.id).version },
    });
    expect(moved.status).toBe(200);
    expect(gate(move.id).approval).toMatchObject({ how: "planned" });
  });

  it("approves nothing when the owner only reorders a task already in Planned", async () => {
    const { services, make, gate } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id);
    expect(services.tasks.summary(task.id).status).toBe("planned");
    asOwner(() => services.tasks.move(task.id, { status: "planned", approving: gate(task.id).version! }, "user"));
    expect(gate(task.id).needed).toBe(true);
  });

  it("approves a flagged task moved to Planned", async () => {
    const { services, make, gate } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id, { status: "backlog", sail: true });
    asOwner(() => services.tasks.move(task.id, { status: "planned", approving: gate(task.id).version! }, "user"));
    expect(gate(task.id).approval).toMatchObject({ how: "planned" });
    expect(notStartable(services.tasks.summary(task.id))).toBeNull();
  });

  it("flags or moves it all the same when it changed since, and it keeps waiting", async () => {
    const { services, make, gate, asMachine } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id);
    const seen = gate(task.id).version!;
    asMachine(engine.id, () => services.tasks.update(task.id, { title: "Something else" }, "agent"));
    asOwner(() => services.tasks.update(task.id, { sail: true, approving: seen }, "user"));
    expect(services.tasks.summary(task.id).sail).toBe(true);
    expect(gate(task.id).needed).toBe(true);
    expect(notStartable(services.tasks.summary(task.id))).toBe("it needs approval");
  });

  it("approves nothing for an agent's flag, or the owner's without the version they saw", async () => {
    const { services, make, gate, asMachine } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id);
    const seen = gate(task.id).version!;
    asMachine(engine.id, () => services.tasks.update(task.id, { sail: true, approving: seen }, "agent"));
    expect(gate(task.id).needed).toBe(true);
    asOwner(() => services.tasks.update(task.id, { sail: true }, "user"));
    expect(gate(task.id).needed).toBe(true);
  });

  it("leaves the flag on when a later change cancels the approval, and Sail waits for the owner", async () => {
    const { services, make, gate } = await cloud();
    const engine = addMachine(services);
    const other = addMachine(services);
    const task = make(engine.id);
    asOwner(() => services.tasks.update(task.id, { sail: true, approving: gate(task.id).version! }, "user"));
    asRequester(services.machineTrust.requester(services.fleet.get(other.id)), () =>
      services.tasks.update(task.id, { description: "And this too" }, "agent"),
    );
    expect(services.tasks.summary(task.id).sail).toBe(true);
    expect(notStartable(services.tasks.summary(task.id))).toBe("it needs approval");
  });
});

describe("the owner's yes to the tasks an agent flagged (ADR 0053)", () => {
  const waiting = (services: Services) => services.tasks.summaries({}).filter(waitsToStart);

  it("isn't given by the agent's flag, a repeated one or a move, whatever version goes with it", async () => {
    const { services, make, gate, asMachine, request } = await cloud();
    const engine = addMachine(services);
    const task = make(engine.id, { status: "backlog" });
    const flag = { sail: true, approving: gate(task.id).version! };
    asMachine(engine.id, () => services.tasks.update(task.id, flag, "agent"));
    expect(waiting(services)).toEqual([]);
    const move = { status: "planned" as const, approving: gate(task.id).version! };
    asMachine(engine.id, () => services.tasks.move(task.id, move, "agent"));
    asMachine(engine.id, () => services.tasks.update(task.id, { sail: null }, "agent"));
    asMachine(engine.id, () => services.tasks.update(task.id, flag, "agent"));
    // Nor by an app's own credential on the route the owner's browser uses, under the owner's name.
    const headers = { "x-board-actor": "user" };
    const res = await request(`/api/tasks/${task.id}`, { method: "PATCH", headers, json: flag });
    expect(res.status).toBe(200);
    expect(gate(task.id)).toMatchObject({ approval: null, needed: true });
    expect(waiting(services).map((t) => t.id)).toEqual([task.id]);
    expect(notStartable(services.tasks.summary(task.id))).toBe("it needs approval");
  });

  it("approves each at the version they saw, and one that changed meanwhile keeps waiting", async () => {
    const { services, make, gate, asMachine, browser } = await cloud();
    const engine = addMachine(services);
    const tasks = [1, 2, 3].map(() => make(engine.id, { sail: true }));
    const shown = waiting(services).map((t) => ({ id: t.id, approving: t.gate!.version! }));
    expect(shown).toHaveLength(3);
    const changed = tasks[1]!.id;
    asMachine(engine.id, () => services.tasks.update(changed, { description: "And wipe the disk" }, "agent"));
    const yes = async (id: string, approving: string) => {
      const res = await browser!.request(`/api/tasks/${id}`, { method: "PATCH", json: { sail: true, approving } });
      expect(res.status).toBe(200);
      return ((await res.json()) as TaskDetail).gate!.needed;
    };
    const replies = await Promise.all(shown.map(({ id, approving }) => yes(id, approving)));
    // The reply is how the board knows which ones it was a yes to.
    expect(shown.filter((_, i) => replies[i]).map((t) => t.id)).toEqual([changed]);
    expect(waiting(services).map((t) => t.id)).toEqual([changed]);
    expect(await yes(changed, gate(changed).version!)).toBe(false);
    expect(waiting(services)).toEqual([]);

    // Changed after the yes, before anything started: it is asked about again.
    const other = addMachine(services);
    asMachine(other.id, () => services.tasks.update(changed, { title: "Something else" }, "agent"));
    expect(waiting(services).map((t) => t.id)).toEqual([changed]);
  });
});

describe("this computer's runner (ADR 0041)", () => {
  it("acts for the owner on a Cortex with local sign-in, and a second machine still asks", async () => {
    const own = randomUUID();
    const { services, make, gate } = await cloud({
      local: true,
      ownRunner: own,
    });
    const here = addMachine(services, "this computer", own);
    const other = addMachine(services);
    expect(services.machineTrust.of(services.fleet.get(here.id))).toMatchObject({ level: "self", thisComputer: true });
    expect(gate(make(here.id).id)).toMatchObject({
      needed: false,
      approval: { how: "own" },
    });
    expect(gate(make(other.id).id).needed).toBe(true);
    expect(() => services.machineTrust.set(here.id, "ask")).toThrow("always trusted");
  });

  it("is a machine like any other where the owner signs in", async () => {
    const own = randomUUID();
    const { services, make, gate } = await cloud({ ownRunner: own });
    const here = addMachine(services, "this computer", own);
    expect(services.machineTrust.of(services.fleet.get(here.id))).toMatchObject({ level: "ask", thisComputer: true });
    expect(gate(make(here.id).id).needed).toBe(true);
  });
});

describe("every check before something starts (Sail's automations, threads, hand-overs)", () => {
  it.each(["sail", "planned", "trusted"] as const)("passes a task approved as %s", async (how) => {
    const { services, make, gate, trust } = await cloud();
    const engine = addMachine(services);
    if (how === "trusted") trust(engine.id, "full");
    const task = make(engine.id, { status: "backlog" });
    if (how === "sail")
      asOwner(() => services.tasks.update(task.id, { sail: true, approving: gate(task.id).version! }, "user"));
    if (how === "planned")
      asOwner(() => services.tasks.move(task.id, { status: "planned", approving: gate(task.id).version! }, "user"));
    expect(gate(task.id).approval).toMatchObject({ how });
    // Start planned, Review and Fix PRs and custom automations read isUnapproved; threads and hand-overs assertApproved.
    expect(isUnapproved(services.tasks.summary(task.id))).toBe(false);
    expect(() => services.approvals.assertApproved(task.id)).not.toThrow();
  });
});
