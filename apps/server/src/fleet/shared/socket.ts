import type { BoardFrame, MachineFrame } from "@repo/contracts";
import type { WebSocket } from "ws";
import type { z } from "zod";

// What both ends of a machine's connection need of a WebSocket (docs/features/fleet.md#a-machine-that-connects-by-itself).

/**
 * How often each end asks the other whether it is still there. Under the minute after which the proxies in front of a
 * cloud server drop a connection nothing is sent on.
 */
export const PING_EVERY_MS = 30_000;

/** A message's bytes, whatever `ws` made of it. */
export function bytesOf(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}

/**
 * How much has arrived on a socket. `ws` tells of a message only once it is whole, and says nowhere how much of one is
 * in, so this asks the TCP socket it keeps.
 */
const bytesRead = (socket: WebSocket): number =>
  // oxlint-disable-next-line no-underscore-dangle -- `ws` has no public name for its socket
  (socket as unknown as { _socket?: { bytesRead: number } | null })._socket?.bytesRead ?? 0;

/**
 * Pings the other end until the socket closes, and ends a socket on which nothing came after the last ping: after a machine slept or
 * a network changed, nothing else would say that it is dead. `onPing` runs before each ping.
 */
export function keepAlive(socket: WebSocket, everyMs: number = PING_EVERY_MS, onPing?: () => void): void {
  /** What had arrived by the last ping; null before the first. */
  let before: number | null = null;
  const timer = setInterval(() => {
    // Closed before the listener below was there.
    if (socket.readyState === socket.CLOSED) return clearInterval(timer);
    // Not only the pong: a long message on its way holds that up behind it.
    if (before !== null && bytesRead(socket) === before) {
      socket.terminate();
      return;
    }
    // `close` comes a while after a socket is ended, and a server that stops may have closed what `onPing` reads by then.
    if (socket.readyState !== socket.OPEN) return;
    onPing?.();
    if (socket.readyState !== socket.OPEN) return;
    before = bytesRead(socket);
    socket.ping();
  }, everyMs);
  timer.unref();
  socket.once("close", () => clearInterval(timer));
}

/** One message: the head's length (4 bytes, big-endian), the head as JSON, then the body as it is. */
export function encodeFrame(head: BoardFrame | MachineFrame, body: Uint8Array = new Uint8Array()): Uint8Array {
  const json = Buffer.from(JSON.stringify(head), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json, body]);
}

/** The head and body of a message; null for one that isn't a frame `schema` knows. The body is a view of `data`. */
export function decodeFrame<T>(schema: z.ZodType<T>, data: Uint8Array): { head: T; body: Uint8Array } | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 4) return null;
  const end = 4 + bytes.readUInt32BE(0);
  if (bytes.length < end) return null;
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8", 4, end));
  } catch {
    return null;
  }
  const head = schema.safeParse(json);
  return head.success ? { head: head.data, body: bytes.subarray(end) } : null;
}
