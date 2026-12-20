import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { BoardFrame, MACHINE_PROTOCOL_VERSION, type MachineDescriptor } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { UNUSED_CREDENTIAL_MS } from "../../services/access/devices.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createMachineConnections } from "./connections.ts";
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

function setup(pingEveryMs?: number, handshakeTimeoutMs?: number) {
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
