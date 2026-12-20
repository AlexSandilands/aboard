import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { BoardFrame, MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { UNUSED_CREDENTIAL_MS } from "../../services/access/devices.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createMachineConnections, storedEpochs, type AskedOver, type ConnectionsDeps } from "./connections.ts";
import { decodeFrame, encodeFrame } from "../shared/socket.ts";

// The ten minutes a new credential has, against the connection a machine opens with it (cortex.md#devices). Over real
// sockets, outward.test.ts.

/** A machine's end of a connection, which answers only when told to. */
class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  frames: BoardFrame[] = [];
  send(data: Uint8Array) {
    this.frames.push(decodeFrame(BoardFrame, data)!.head);
  }
  ping() {}
  close() {
    this.terminate();
  }
  terminate() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  /** Says who it is, which the board asked first. */
  answer() {
    this.emit("message", encodeFrame({ type: "response", id: 1, status: 200, headers: {} }, Buffer.from("{}")));
  }
  refusal = () => this.frames.find((f) => f.type === "refused")?.message ?? null;
}

function setup(pingEveryMs?: number, handshakeTimeoutMs?: number, more: Partial<ConnectionsDeps> = {}) {
  let now = new Date("2026-01-01T00:00:00.000Z");
  const h = createTestHarness({ integrations: { now: () => now } });
  const { devices } = h.services;
  const { fleet } = h.integrations;
  const connections = createMachineConnections({
    board: () => ({ instanceId: randomUUID(), name: "board" }),
    active: (id) => devices.active(id),
    readDescriptor: () =>
      Promise.resolve({
        instanceId: "6f1c1b5e-57a1-4c6b-9a53-6d1c3a1f0b11",
        name: "engine",
        protocolVersion: MACHINE_PROTOCOL_VERSION,
      } as MachineDescriptor),
    admit: (device, descriptor) => fleet.admit(device, descriptor),
    joined: (device, descriptor) => fleet.joined(device, descriptor),
    log: { warn: () => {}, info: () => {} },
    ...(pingEveryMs === undefined ? {} : { pingEveryMs }),
    ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
    ...more,
  });
  const { device, token } = devices.add({ kind: "runner", name: "engine" });
  const open = () => {
    const socket = new FakeSocket();
    return { socket, accepted: connections.accept(device, socket as unknown as WebSocket) };
  };
  return {
    h,
    devices,
    device,
    token,
    open,
    connections,
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}

describe("a connection made with a credential nobody has used yet", () => {
  it("keeps the credential for good once the machine has joined, however late", async () => {
    const { h, devices, device, token, open, advance } = setup();
    const { socket, accepted } = open();
    advance(UNUSED_CREDENTIAL_MS - 1);
    socket.answer();
    await accepted;
    advance(1);
    expect(socket.readyState).toBe(socket.OPEN);
    expect(devices.verify(token)).toMatchObject({ id: device.id, expiresAt: null });
    expect(h.services.fleet.list()).toHaveLength(1);
  });

  it("is refused when the machine says who it is too late", async () => {
    const { h, devices, device, open, advance } = setup();
    const { socket, accepted } = open();
    advance(UNUSED_CREDENTIAL_MS);
    socket.answer();
    await accepted;
    expect(socket.refusal()).toContain("ran out before the machine joined");
    expect(socket.readyState).not.toBe(socket.OPEN);
    expect(devices.active(device.id)).toBe(false);
    expect(h.services.fleet.list()).toEqual([]);
  });

  it("is ended by the pings when the machine never says who it is", async () => {
    const { socket, accepted } = (() => {
      const { open, advance } = setup(5);
      const opened = open();
      advance(UNUSED_CREDENTIAL_MS);
      return opened;
    })();
    await vi.waitFor(() => expect(socket.readyState).not.toBe(socket.OPEN));
    expect(socket.refusal()).toContain("ran out");
    await accepted;
  });
});

describe("a machine slow to say who it is", () => {
  it("has its connection closed, not refused, so it tries again on its usual wait rather than its longest", async () => {
    const { open, h } = setup(undefined, 20);
    const { socket, accepted } = open();
    await accepted;
    expect(socket.readyState).not.toBe(socket.OPEN);
    expect(socket.refusal()).toBeNull();
    expect(h.services.fleet.list()).toEqual([]);
  });
});

describe("a machine that connects again while the board still holds its old connection", () => {
  it("is reached over the new one, and the old one's end later takes nothing away", async () => {
    const { open, connections, device } = setup();
    const first = open();
    first.socket.answer();
    await first.accepted;
    expect(connections.connected(device.id)).toBe(true);

    // The machine lost the first connection without the board hearing of it, and opened another.
    const second = open();
    second.socket.answer();
    await second.accepted;
    expect(first.socket.readyState).not.toBe(first.socket.OPEN);
    expect(second.socket.readyState).toBe(second.socket.OPEN);
    expect(connections.connected(device.id)).toBe(true);

    // A request goes over the new connection only.
    const before = { first: first.socket.frames.length, second: second.socket.frames.length };
    void connections.request(device.id, "/fleet/settings", {}, 1_000).catch(() => {});
    expect(first.socket.frames.length).toBe(before.first);
    await vi.waitFor(() => expect(second.socket.frames.length).toBe(before.second + 1));
    expect(second.socket.frames.at(-1)).toMatchObject({ type: "request", path: "/fleet/settings" });

    // The old one's close, heard late, leaves the machine connected by the new one.
    first.socket.terminate();
    await Promise.resolve();
    expect(connections.connected(device.id)).toBe(true);
    second.socket.terminate();
    await vi.waitFor(() => expect(connections.connected(device.id)).toBe(false));
  });
});

describe("the number Cortex gives each connection (ADR 0048)", () => {
  it("is said in the welcome, and each new connection's is higher", async () => {
    const { open } = setup();
    const epochs: number[] = [];
    for (let i = 0; i < 2; i++) {
      const { socket, accepted } = open();
      socket.answer();
      await accepted;
      const welcome = socket.frames.find((f) => f.type === "welcome");
      expect(welcome?.type === "welcome" ? welcome.epoch : null).toBeTypeOf("number");
      if (welcome?.type === "welcome") epochs.push(welcome.epoch!);
    }
    expect(epochs[1]).toBeGreaterThan(epochs[0]!);
  });

  it("keeps rising after a restart, counted where the server keeps its settings", async () => {
    const kept = new Map<string, unknown>();
    const settings = {
      get: (key: string) => kept.get(key),
      set: (key: string, value: unknown) => kept.set(key, value),
    };
    const write = <T>(run: () => T) => run();
    // Before the restart, and after it: a new process with the same store.
    const before = storedEpochs(settings, write);
    const seen = [before(), before()];
    const after = storedEpochs(settings, write);
    seen.push(after());
    expect(seen).toEqual([1, 2, 3]);

    // And as the welcome says it.
    const { open } = setup(undefined, undefined, { nextEpoch: after });
    const { socket, accepted } = open();
    socket.answer();
    await accepted;
    expect(socket.frames.find((f) => f.type === "welcome")).toMatchObject({ epoch: 4 });
  });

  it("stamps since when the machine has been away as its live connection closes, and clears it as one joins", async () => {
    const { open, connections, device } = setup();
    expect(connections.awaySince(device.id)).toBeNull();
    const first = open();
    first.socket.answer();
    await first.accepted;
    expect(connections.awaySince(device.id)).toBeNull();
    first.socket.terminate();
    await vi.waitFor(() => expect(connections.awaySince(device.id)).toBeInstanceOf(Date));
    const second = open();
    second.socket.answer();
    await second.accepted;
    expect(connections.awaySince(device.id)).toBeNull();
  });
});

describe("the losses a machine is owed, told as it connects (ADR 0048)", () => {
  it("are sent over the new connection, again after a failure, and nothing on it is granted until they are kept", async () => {
    let tries = 0;
    let keep!: () => void;
    const kept = new Promise<void>((resolve) => (keep = resolve));
    const seen: Array<{ epoch: number; revoked: boolean; live: boolean }> = [];
    let over: AskedOver | null = null;
    const { open } = setup(undefined, undefined, {
      revokeRetryMs: 5,
      revoke: async () => {
        tries += 1;
        if (tries === 1) throw new Error("the machine didn't answer");
        await kept;
      },
      ask: (asker) => {
        over = asker.connection;
        seen.push({ epoch: over.epoch, revoked: over.revoked(), live: over.live() });
        return Promise.resolve(null);
      },
    });
    const { socket, accepted } = open();
    socket.answer();
    await accepted;
    const askNow = (id: number) =>
      socket.emit("message", encodeFrame({ type: "ask", id, board: null, method: "startGrant" }, Buffer.from("{}")));
    askNow(10);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    // Asked before the losses were kept: the ask says so, and Cortex refuses a grant on it for now.
    expect(seen[0]).toMatchObject({ revoked: false, live: true });
    // Tried again after the failure, and kept.
    await vi.waitFor(() => expect(tries).toBe(2));
    keep();
    await vi.waitFor(() => expect(over?.revoked()).toBe(true));
    // A connection that ends isn't the live one any more.
    socket.terminate();
    await vi.waitFor(() => expect(over?.live()).toBe(false));
    expect(tries).toBe(2);
  });
});
