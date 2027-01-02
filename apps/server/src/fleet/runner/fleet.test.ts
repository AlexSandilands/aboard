import {
  BRAND,
  FLEET_DESCRIPTOR_PATH,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_UPDATE_PATH,
  SERVER_CHECKSUMS,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../../errors.ts";
import { createTestHarness } from "../../test/harness.ts";
import { machineLine } from "../../test/machineSocket.ts";
import type { ProbeResult } from "./logins.ts";

// A board and a runner, each the real app on its own in-memory database. The runner joins the board as a machine
// does and connects to it over an in-memory socket (ADR 0027); `net` changes what the board reads back from it.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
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
  it("on an older protocol exchanges nothing, either way, but the request to update, until it is updated", async () => {
    const { board, fleet, net, line, id, reasonOf } = await setup({ releaseUrl: "http://releases.test" });
    const { id: projectId } = board.services.projects.create({ title: "P" });
    const task = board.services.tasks.create({ title: "Secret plan", projectId });
    const ask = () => line.askAnyway("findTask", { ref: task.id });
    await fleet.check(id);
    expect(await ask()).toMatchObject({ id: task.id });

    net.descriptor = (d) => ({ ...d, protocolVersion: MACHINE_PROTOCOL_VERSION - 1, version: "0.0.0-old" });
    const failed = { state: "failed", targetVersion: BRAND.version, error: "The download doesn't match its checksum" };
    net.updateAnswer = failed;
    net.sent.length = 0;
    await line.connect();
    const machine = await fleet.check(id);
    expect(machine).toMatchObject({
      connection: "needs-update",
      activeRoute: 0,
      versionState: "older",
      version: "0.0.0-old",
    });
    expect(machine.error).toContain("updated");
    // The board asked it to update, by itself, and shows what the runner answered.
    const requests = () => net.sent.filter((s) => s.path === FLEET_UPDATE_PATH).map((s) => JSON.parse(s.body ?? "{}"));
    expect(requests()).toEqual([{ version: BRAND.version, now: false }]);
    expect(machine.update).toEqual(failed);
    // Its status isn't read, and no other request reaches it.
    expect(net.sent.map((s) => s.path).filter((p) => p !== FLEET_DESCRIPTOR_PATH && p !== FLEET_UPDATE_PATH)).toEqual(
      [],
    );
    expect(await reasonOf(fleet.request(id, FLEET_SESSION_PATH))).toMatch(/^CONFLICT: .*isn't connected/);
    // Its welcome still says this is Cortex, which the machine knows its server by, while every ask is refused.
    expect(line.offersAsks()).toBe(true);
    await expect(ask()).rejects.toThrow(/update/i);

    // A failed update isn't asked for again by itself, only when the user does.
    await fleet.check(id);
    expect(requests()).toHaveLength(1);
    await fleet.requestUpdate(id, true);
    expect(requests().slice(1)).toEqual([{ version: BRAND.version, now: true }]);

    // Updated: it speaks our protocol again and is connected.
    net.descriptor = (d) => d;
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", versionState: "same", update: null });
  });

  it("is asked to update once when it is behind and can by itself, and never when it is newer or can't", async () => {
    const { fleet, net, id, reasonOf } = await setup({ releaseUrl: "http://releases.test" });
    const asked = () => net.sent.filter((s) => s.path === FLEET_UPDATE_PATH).map((s) => JSON.parse(s.body ?? "{}"));
    // Behind, but not installed by the script (what the runner under test truly is).
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old" });
    expect(await fleet.check(id)).toMatchObject({ versionState: "older", selfUpdate: false, update: null });
    // Newer: the board refuses to send it back a version even when asked to.
    net.descriptor = (d) => ({ ...d, version: "9.9.9" });
    net.status = (s) => ({ ...s, version: "9.9.9", selfUpdate: true });
    expect(await fleet.check(id)).toMatchObject({ versionState: "newer", update: null });
    expect(await reasonOf(fleet.requestUpdate(id, true))).toMatch(/^CONFLICT: .*never moved back/);
    // Run by the desktop app, which updates it, on any protocol.
    for (const [protocolVersion, connection] of [
      [MACHINE_PROTOCOL_VERSION - 1, "needs-update"],
      [MACHINE_PROTOCOL_VERSION, "connected"],
    ] as const) {
      net.descriptor = (d) => ({ ...d, version: "0.0.0-old", protocolVersion, updatesWithApp: true });
      expect(await fleet.check(id)).toMatchObject({ connection, versionState: "older", updatesWithApp: true });
      expect(await reasonOf(fleet.requestUpdate(id, true))).toMatch(/^CONFLICT: .*update .* on engine/);
    }
    expect(asked()).toEqual([]);

    // A runner the install script installed, which reports the update it was asked for, as a real one does.
    const waiting = { state: "waiting", targetVersion: BRAND.version, error: null };
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old" });
    net.updateAnswer = waiting;
    net.status = (s) => ({
      ...s,
      version: "0.0.0-old",
      selfUpdate: true,
      runsInFlight: 2,
      ...(asked().length > 0 ? { update: waiting } : {}),
    });
    expect(await fleet.check(id)).toMatchObject({ connection: "connected", versionState: "older", update: waiting });
    // From here its status says how the update goes.
    expect(await fleet.check(id)).toMatchObject({ update: waiting, runsInFlight: 2 });
    expect(asked()).toEqual([{ version: BRAND.version, now: false }]);
    // The user not waiting for the runs is a second request, with `now`.
    await fleet.requestUpdate(id, true);
    expect(asked().slice(1)).toEqual([{ version: BRAND.version, now: true }]);
  });

  it("is asked again every ten minutes when the release wasn't ready, and not after any other failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { fleet, net, id } = await setup({ releaseUrl: "http://releases.test" });
    const asked = () => net.sent.filter((s) => s.path === FLEET_UPDATE_PATH).length;
    const failed = (error: string) => ({ state: "failed", targetVersion: BRAND.version, error });
    let update = failed(`http://releases.test/${SERVER_CHECKSUMS} answered 404`);
    net.descriptor = (d) => ({ ...d, version: "0.0.0-old" });
    net.updateAnswer = { state: "downloading", targetVersion: BRAND.version, error: null };
    net.status = (s) => ({ ...s, version: "0.0.0-old", selfUpdate: true, ...(asked() > 0 ? { update } : {}) });
    const pass = async (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await fleet.check(id);
      return asked();
    };
    expect([await pass(0), await pass(9), await pass(1), await pass(1), await pass(9)]).toEqual([1, 1, 2, 2, 3]);
    update = failed("The download doesn't match its checksum");
    expect(await pass(60)).toBe(3);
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
