import {
  FLEET_SETTINGS_PATH,
  BRAND,
  FLEET_DESCRIPTOR_PATH,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_UPDATE_PATH,
  FleetResponse,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import { createTestHarness } from "../../test/harness.ts";
import { machineLine } from "../../test/machineSocket.ts";
import { signInBrowser } from "../../test/signIn.ts";
import type { ProbeResult } from "./logins.ts";

// A board and a runner, each the real app on its own in-memory database. The runner joins the board as a machine
// does and connects to it over an in-memory socket (ADR 0027); `net` changes what the board reads back from it.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function setup(options: { releaseUrl?: string } = {}) {
  const loggedIn: ProbeResult = { code: 0, stdout: "", stderr: "" };
  const runner = createTestHarness({
    role: "runner",
    integrations: {
      // gh is installed and logged in; nothing else is on the PATH.
      runnerHost: {
        logins: { find: (command) => (command === "gh" ? "/usr/bin/gh" : null), run: () => Promise.resolve(loggedIn) },
        // Not the test process's environment, which under a runner service says it can update itself.
        update: { env: {} },
      },
    },
  });
  runner.services.settings.update({ machineName: "engine" });
  const net = {
    /** Changes the descriptor the board reads, to stand in for a runner on another version. */
    descriptor: (d: Record<string, unknown>): Record<string, unknown> => d,
    /** Changes the status the board reads, to stand in for a runner the install script installed. */
    status: (s: Record<string, unknown>): Record<string, unknown> => s,
    /** What the runner answers an update request with, in place of its own answer. */
    updateAnswer: null as Record<string, unknown> | null,
    sent: [] as Array<{ path: string; method: string; body: string | null }>,
  };

  const board = createTestHarness({ ...options, integrations: { log: { warn: () => {} } } });
  const fleet = board.integrations.fleet;
  const device = board.services.devices.add({ kind: "runner", name: "engine" }).device;
  const line = machineLine(board, runner, device, {
    before: async (path, method, body) => {
      net.sent.push({ path, method, body: body.length > 0 ? new TextDecoder().decode(body) : null });
    },
    after: async (path, res) => {
      if (path === FLEET_UPDATE_PATH && net.updateAnswer) return Response.json(net.updateAnswer);
      if (!res.ok) return res;
      if (path === FLEET_STATUS_PATH) return Response.json(net.status((await res.json()) as Record<string, unknown>));
      if (path === FLEET_DESCRIPTOR_PATH) {
        return Response.json(net.descriptor((await res.json()) as Record<string, unknown>));
      }
      return res;
    },
  });
  cleanups.push(() => {
    line.drop();
    fleet.stop();
  });
  await line.connect();
  const machine = board.services.fleet.byInstance(runner.instanceId);
  if (!machine) throw new Error("The machine didn't join");
  const id = machine.id;

  const reasonOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return "no error";
    } catch (error) {
      if (error instanceof AppError) return `${error.code}: ${error.message}`;
      throw error;
    }
  };
  return { board, runner, fleet, net, line, id, device, reasonOf };
}

describe("a machine that connects", () => {
  it("is connected, on the board's version, with what is missing on it reported login by login", async () => {
    const { board, fleet, runner, id, device } = await setup();
    const machine = await fleet.check(id);
    expect(machine).toMatchObject({
      name: "engine",
      prefix: "E",
      instanceId: runner.instanceId,
      routes: [{ kind: "socket", deviceId: device.id }],
      connection: "connected",
      activeRoute: 0,
      version: BRAND.version,
      protocolVersion: MACHINE_PROTOCOL_VERSION,
      runsInFlight: 0,
      versionState: "same",
      update: null,
    });
    expect(machine.logins?.map((l) => [l.name, l.state])).toEqual([
      ["claude", "missing"],
      ["codex", "missing"],
      ["gh", "ok"],
      ["git", "missing"],
    ]);
    expect(board.events.some((e) => e.type === "fleet.changed")).toBe(true);
  });

  it("is unreachable while its connection is closed and connected again when it opens one", async () => {
    const { fleet, line, id, reasonOf } = await setup();
    line.drop();
    await Promise.resolve();
    expect(await fleet.check(id)).toMatchObject({ connection: "unreachable", activeRoute: null });
    expect(await reasonOf(fleet.request(id, FLEET_SESSION_PATH))).toMatch(/^CONFLICT: .*isn't connected/);
    await line.connect();
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", error: null });
    expect((await fleet.request(id, FLEET_SESSION_PATH)).status).toBe(200);
  });

  it("needs a runner of protocol 2 updated: its Sail config wants the switches and automations no longer sent", async () => {
    const { fleet, net, id } = await setup({ releaseUrl: "http://releases.test" });
    await fleet.check(id);
    // A runner that ran Sail's engine itself: it refuses a MachineSailConfig without `settings` and `custom`, and would
    // keep its limits, pause and gate stale while the two still said they could talk.
    net.descriptor = (d) => ({ ...d, protocolVersion: 2, version: "0.0.0-engine" });
    const machine = await fleet.check(id);
    expect(machine).toMatchObject({ connection: "needs-update", version: "0.0.0-engine" });
    expect(machine.error).toContain("updated");
  });

  it("takes no asks from a runner of another protocol, though its connection stays up for the update", async () => {
    const { fleet, net, id, line, board } = await setup({ releaseUrl: "http://releases.test" });
    const task = board.services.tasks.create({
      title: "Secret plan",
      projectId: board.services.projects.create({ title: "P" }).id,
    });
    expect(line.offersAsks()).toBe(true);
    expect(await line.askAnyway("findTask", { ref: task.id })).toMatchObject({ id: task.id });
    net.descriptor = (d) => ({ ...d, protocolVersion: 2, version: "0.0.0-engine" });
    await line.connect();
    expect(await fleet.check(id)).toMatchObject({ connection: "needs-update" });
    // Its welcome still says this is Cortex, which the machine knows its server by, while every ask is refused.
    expect(line.offersAsks()).toBe(true);
    await expect(line.askAnyway("findTask", { ref: task.id })).rejects.toThrow(/update/i);
  });

  it("on an older protocol version needs updating: nothing is exchanged with it but the update request", async () => {
    const { fleet, net, id, reasonOf } = await setup({ releaseUrl: "http://releases.test" });
    await fleet.check(id);
    net.descriptor = (d) => ({ ...d, protocolVersion: MACHINE_PROTOCOL_VERSION - 1, version: "0.0.0-old" });
    const failed = { state: "failed", targetVersion: BRAND.version, error: "The download doesn't match its checksum" };
    net.updateAnswer = failed;
    net.sent.length = 0;
    const machine = await fleet.check(id);
    expect(machine).toMatchObject({
      connection: "needs-update",
      activeRoute: 0,
      versionState: "older",
      version: "0.0.0-old",
    });
    expect(machine.error).toContain("updated");
    // The board asked it to update, by itself, and shows what the runner answered.
    const update = net.sent.find((s) => s.path === FLEET_UPDATE_PATH);
    expect(JSON.parse(update?.body ?? "{}")).toEqual({ version: BRAND.version, now: false });
    expect(machine.update).toEqual(failed);
    // Its status isn't read, and no other request reaches it.
    expect(net.sent.map((s) => s.path).filter((p) => p !== FLEET_DESCRIPTOR_PATH && p !== FLEET_UPDATE_PATH)).toEqual(
      [],
    );
    expect(await reasonOf(fleet.request(id, FLEET_SESSION_PATH))).toMatch(/^CONFLICT: .*isn't connected/);

    // A failed update isn't asked for again by itself, only when the user does.
    net.sent.length = 0;
    await fleet.check(id);
    expect(net.sent.some((s) => s.path === FLEET_UPDATE_PATH)).toBe(false);
    await fleet.requestUpdate(id, true);
    expect(JSON.parse(net.sent.find((s) => s.path === FLEET_UPDATE_PATH)?.body ?? "{}")).toEqual({
      version: BRAND.version,
      now: true,
    });

    // Updated: it speaks our protocol again and is connected.
    net.descriptor = (d) => d;
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", versionState: "same", update: null });
  });

  it("that is behind the board is asked to update once, and not again while it says it is waiting", async () => {
    const { fleet, net, id } = await setup({ releaseUrl: "http://releases.test" });
    const waiting = { state: "waiting", targetVersion: BRAND.version, error: null };
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old" });
    net.updateAnswer = waiting;
    net.sent.length = 0;
    const asked = () => net.sent.filter((s) => s.path === FLEET_UPDATE_PATH).map((s) => JSON.parse(s.body ?? "{}"));
    // A runner the install script installed, which reports the update it was asked for, as a real one does.
    net.status = (s) => ({
      ...s,
      version: "0.0.0-old",
      selfUpdate: true,
      runsInFlight: 2,
      ...(asked().length > 0 ? { update: waiting } : {}),
    });

    expect(await fleet.check(id)).toMatchObject({ connection: "connected", versionState: "older", update: waiting });
    expect(asked()).toEqual([{ version: BRAND.version, now: false }]);

    // From here its status says how the update goes.
    expect(await fleet.check(id)).toMatchObject({ update: waiting, runsInFlight: 2 });
    expect(asked()).toHaveLength(1);

    // The user not waiting for the runs is a second request, with `now`.
    await fleet.requestUpdate(id, true);
    expect(asked().at(-1)).toEqual({ version: BRAND.version, now: true });
  });

  it("is told again after a failed request to update, when it answers just as before it", async () => {
    const { board, fleet, net, id } = await setup({ releaseUrl: "http://releases.test" });
    await fleet.check(id);
    net.updateAnswer = { state: "failed", targetVersion: BRAND.version, error: "The connection dropped" };
    expect((await fleet.requestUpdate(id, true)).update).toMatchObject({ state: "failed" });
    board.events.length = 0;
    expect((await fleet.check(id)).update).toBeNull();
    expect(board.events.filter((e) => e.type === "fleet.changed")).toHaveLength(1);
    await fleet.check(id);
    expect(board.events.filter((e) => e.type === "fleet.changed")).toHaveLength(1);
  });

  it("that can't update itself, or is newer than the board, is never asked to", async () => {
    const { fleet, net, id, reasonOf } = await setup({ releaseUrl: "http://releases.test" });
    const asked = () => net.sent.some((s) => s.path === FLEET_UPDATE_PATH);
    // Behind, but not installed by the script (what the runner under test truly is).
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old" });
    expect(await fleet.check(id)).toMatchObject({ versionState: "older", selfUpdate: false, update: null });
    expect(asked()).toBe(false);
    // Newer: left alone, and the board refuses to send it back a version even when asked to.
    net.descriptor = (d) => ({ ...d, version: "9.9.9" });
    net.status = (s) => ({ ...s, version: "9.9.9", selfUpdate: true });
    expect(await fleet.check(id)).toMatchObject({ versionState: "newer", update: null });
    expect(await reasonOf(fleet.requestUpdate(id, true))).toMatch(/^CONFLICT: .*never moved back/);
    expect(asked()).toBe(false);
  });

  it("that runs inside the app on its machine is reported as behind, on any protocol, and never asked to update", async () => {
    const { fleet, net, id, reasonOf } = await setup({ releaseUrl: "http://releases.test" });
    const asked = () => net.sent.some((s) => s.path === FLEET_UPDATE_PATH);
    // A runner the desktop app runs, of an older version: the app it is part of updates it.
    net.descriptor = (d) => ({
      ...d,
      version: "0.0.0-old",
      protocolVersion: MACHINE_PROTOCOL_VERSION - 1,
      updatesWithApp: true,
    });
    expect(await fleet.check(id)).toMatchObject({
      connection: "needs-update",
      versionState: "older",
      updatesWithApp: true,
      update: null,
    });
    expect(asked()).toBe(false);
    expect(await reasonOf(fleet.requestUpdate(id, true))).toMatch(/^CONFLICT: .*update .* on engine/);
    expect(asked()).toBe(false);
    // The same protocol, behind: still left to the app.
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old", updatesWithApp: true });
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", versionState: "older" });
    expect(asked()).toBe(false);
  });

  it("is renamed and re-prefixed, and removing it ends its session on the runner", async () => {
    const { fleet, net, id } = await setup();
    await fleet.check(id);
    expect(fleet.update(id, { name: "Engine", prefix: "EN" })).toMatchObject({ name: "Engine", prefix: "EN" });
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", activeRoute: 0 });
    net.sent.length = 0;
    await fleet.remove(id);
    expect(fleet.list().machines).toEqual([]);
    expect(net.sent).toContainEqual(expect.objectContaining({ path: FLEET_SESSION_PATH, method: "DELETE" }));
  });
});

describe("the Fleet API", () => {
  it("lists machines with what the line to install one needs, and checks, renames and removes one", async () => {
    const { board, id, net } = await setup();
    const list = FleetResponse.parse(await (await board.request("/api/fleet")).json());
    expect(list).toMatchObject({
      machines: [{ id }],
      releaseAvailable: false,
      releaseUrl: null,
      version: BRAND.version,
    });
    // For a page still open from an earlier version.
    expect(list.installCommand).toContain(`/v${BRAND.version}/install-runner.sh | sh`);

    // Checking, renaming and removing a machine decide what tasks are started with: the owner's, from a browser.
    const owner = await signInBrowser(board);
    const checked = await owner.request(`/api/fleet/${id}/check`, { method: "POST" });
    expect(await checked.json()).toMatchObject({ connection: "connected" });
    const renamed = await owner.request(`/api/fleet/${id}`, { method: "PATCH", json: { prefix: "x9" } });
    expect(await renamed.json()).toMatchObject({ prefix: "X9" });
    // Its colour too, from an agent least of all: a hue, and nothing else.
    const colored = (from: typeof owner | typeof board, color: unknown) =>
      from.request(`/api/fleet/${id}`, { method: "PATCH", json: { color } });
    expect(await (await colored(owner, 300)).json()).toMatchObject({ color: 300 });
    expect((await colored(board, 25)).status).toBe(403);
    expect([(await colored(owner, 360)).status, (await colored(owner, "red")).status]).toEqual([400, 400]);
    expect(await (await colored(owner, 300)).json()).toMatchObject({ color: 300 });
    // Share session history goes to the machine with the board's settings at once.
    net.sent.length = 0;
    const unshared = await owner.request(`/api/fleet/${id}`, { method: "PATCH", json: { shareSessions: false } });
    expect(await unshared.json()).toMatchObject({ shareSessions: false });
    await expect
      .poll(() => net.sent.find((s) => s.path === FLEET_SETTINGS_PATH)?.body)
      .toContain('"shareSessions":false');
    expect((await owner.request(`/api/fleet/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await owner.request("/api/fleet/nope/check", { method: "POST" })).status).toBe(404);
  });

  it("is a board's: a runner has no machines to connect to", async () => {
    const { runner } = await setup();
    expect((await runner.request("/api/fleet")).status).toBe(404);
  });
});

describe("a runner's status", () => {
  it("carries each project's push in memory, and reads a runner that sends none or sends one it can't read", async () => {
    const { fleet, net, id } = await setup();
    // A runner with no projects yet has nothing to say: its git login stands for the machine.
    expect((await fleet.check(id)).pushes).toBeNull();
    const failing = {
      projectId: "p1",
      title: "aboard",
      transport: "https",
      host: "github.com",
      state: "failing",
      detail: "HTTPS push to github.com has no credentials.",
      command: "gh auth setup-git",
    };
    net.status = (s) => ({ ...s, pushes: [failing, { ...failing, projectId: "p2", state: "levitating" }] });
    expect((await fleet.check(id)).pushes).toEqual([failing]);
    // A runner from before per-project checks.
    net.status = (s) => {
      const { pushes: _pushes, ...rest } = s;
      return rest;
    };
    const old = await fleet.check(id);
    expect(old).toMatchObject({ connection: "connected", pushes: null });
    expect(old.logins?.length).toBeGreaterThan(0);
  });
});
