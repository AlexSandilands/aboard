import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { keepAlive } from "./socket.ts";

/** What `keepAlive` uses of a `ws` socket, whose state changes before it says so with `close`, or without saying. */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  /** Each ping is answered, so the socket never counts as silent. */
  readonly _socket = { bytesRead: 0 };
  ping = vi.fn<() => void>(() => {
    // oxlint-disable-next-line no-underscore-dangle -- the name `ws` gives the socket it reads
    this._socket.bytesRead += 1;
  });
  terminate = vi.fn<() => void>();
}

describe("keepAlive", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const kept = () => {
    const socket = new FakeSocket();
    const onPing = vi.fn<() => void>();
    keepAlive(socket as unknown as WebSocket, 100, onPing);
    return { socket, onPing };
  };

  it("asks before each ping while the socket is open", () => {
    const { socket, onPing } = kept();
    vi.advanceTimersByTime(300);
    expect(onPing).toHaveBeenCalledTimes(3);
    expect(socket.ping).toHaveBeenCalledTimes(3);
  });

  // A server that stops ends its sockets and then closes the database `onPing` reads.
  it("asks nothing once the socket is closing, before its close event has come", () => {
    const { socket, onPing } = kept();
    socket.readyState = 2;
    vi.advanceTimersByTime(300);
    expect(onPing).not.toHaveBeenCalled();
    expect(socket.ping).not.toHaveBeenCalled();
  });

  it("stops for a socket that had closed already, whose close event never comes", () => {
    const { socket, onPing } = kept();
    socket.readyState = socket.CLOSED;
    vi.advanceTimersByTime(100);
    expect(onPing).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
