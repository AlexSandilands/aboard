import { EventEmitter } from "node:events";
import {
  BoardFrame,
  FLEET_DESCRIPTOR_PATH,
  servedOverConnection,
  type MachineFrame,
  type PairedBoard,
} from "@repo/contracts";
import type { WebSocket } from "ws";
import { asConnected } from "../http/guard.ts";
import { CortexUnreachableError, type CortexLink } from "../fleet/runner/cortexLink.ts";
import { CONNECTION_PAIRING_ID } from "../fleet/runner/outward.ts";
import { decodeFrame, encodeFrame } from "../fleet/shared/socket.ts";
import type { createTestHarness } from "./harness.ts";

// A machine's connection to its board without a network (ADR 0027): the board's end is a socket the board accepts as
// from `/fleet/connect`, and the machine's end answers as `outward.ts` does, into the runner's own app, and asks with
// frames when the board takes asks (ADR 0042).

type App = ReturnType<typeof createTestHarness>;

/** The board's end: what of `ws` the board's connection code uses. */
class MemorySocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  /** What `keepAlive` reads to see that something came. A ping counts, as its pong would. */
  readonly _socket = { bytesRead: 0 };

  constructor(private readonly toMachine: (bytes: Uint8Array) => void) {
    super();
  }

  send(data: Uint8Array): void {
    if (this.readyState !== this.OPEN) return;
    const copy = new Uint8Array(data);
    queueMicrotask(() => this.toMachine(copy));
  }

  /** A frame from the machine. */
  receive(bytes: Uint8Array): void {
    if (this.readyState !== this.OPEN) return;
    // oxlint-disable-next-line no-underscore-dangle -- the name `ws` gives the socket it reads
    this._socket.bytesRead += bytes.length;
    this.emit("message", Buffer.from(bytes));
  }

  ping(): void {
    // oxlint-disable-next-line no-underscore-dangle -- the name `ws` gives the socket it reads
    this._socket.bytesRead += 1;
  }

  close(): void {
    this.end();
  }

  terminate(): void {
    this.end();
  }

  end(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    // After what was sent before it, as on a real socket.
    queueMicrotask(() => this.emit("close", 1000, Buffer.alloc(0)));
  }
}

export interface MachineLineHooks {
  /** Runs before the runner answers a board's call. */
  before?: (path: string, method: string, body: Uint8Array) => Promise<void>;
  /** Runs once the runner has answered: the answer to send back, or null to lose it with the connection. */
  after?: (path: string, res: Response) => Promise<Response | null>;
}

export interface MachineLine {
  /** Whether the board has let this connection in. */
  connected(): boolean;
  /** Opens a connection and waits until the board has let it in (or refused it, which throws). */
  connect(): Promise<void>;
  /** Ends the connection, as a machine that lost its network. */
  drop(): void;
  /** The runner's link to the Cortex it works for, while it is connected to one; null otherwise. */
  cortex(): CortexLink | null;
  /** Who the board said it is in its last welcome. */
  board(): PairedBoard | null;
  /** Sends an ask whatever the welcome said, as a machine that doesn't heed it would. */
  askAnyway(method: string, params: unknown): Promise<unknown>;
  /** Whether the last welcome offered asks. */
  offersAsks(): boolean;
}

/** `app`, a runner, connects to `board` with the credential of `device`. Call `connect` to open the connection. */
export function machineLine(
  board: App,
  app: App,
  device: { id: string; name: string },
  hooks: MachineLineHooks = {},
): MachineLine {
  let socket: MemorySocket | null = null;
  let welcomed: { board: PairedBoard; asks: boolean; choosesBoard: boolean; epoch: number | null } | null = null;
  /** As the machine keeps it in its connection file: who the board was, and whether it is a Cortex. */
  let last: { board: PairedBoard; asks: boolean } | null = null;
  let downSince: Date | null = new Date();
  let lastAsk = 0;
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const pairing = (to: PairedBoard, epoch: number | null) => ({
    tokenId: CONNECTION_PAIRING_ID,
    board: to,
    pairedAt: new Date().toISOString(),
    lastUsedAt: null,
    ...(epoch === null ? {} : { epoch }),
  });

  const toBoard = (on: MemorySocket, head: MachineFrame, body?: Uint8Array) => {
    const bytes = encodeFrame(head, body);
    queueMicrotask(() => on.receive(bytes));
  };

  async function answer(on: MemorySocket, head: Extract<BoardFrame, { type: "request" }>, body: Uint8Array) {
    const { pathname, search } = new URL(head.path, "http://machine.invalid");
    const allowed = welcomed ? servedOverConnection(pathname) : pathname === FLEET_DESCRIPTOR_PATH;
    let res: Response;
    if (!allowed) {
      res = Response.json(
        { error: { code: "NOT_FOUND", message: `Not over a connection: ${pathname}` } },
        { status: 404 },
      );
    } else {
      await hooks.before?.(pathname, head.method, body);
      const request = new Request(`http://127.0.0.1${pathname}${search}`, {
        method: head.method,
        headers: head.headers,
        ...(head.method === "GET" || body.length === 0 ? {} : { body: new Uint8Array(body) }),
      });
      const to = welcomed?.board ?? { instanceId: board.instanceId, name: "board" };
      res = await app.app.fetch(asConnected(request, pairing(to, welcomed?.epoch ?? null)));
    }
    const sent = hooks.after ? await hooks.after(pathname, res) : res;
    if (sent === null || on.readyState !== on.OPEN) {
      if (socket === on) drop();
      return;
    }
    const bytes = new Uint8Array(await sent.arrayBuffer());
    toBoard(
      on,
      { type: "response", id: head.id, status: sent.status, headers: Object.fromEntries(sent.headers) },
      bytes,
    );
  }

  function drop(): void {
    const on = socket;
    socket = null;
    welcomed = null;
    if (!downSince) downSince = new Date();
    for (const { reject } of waiting.values()) reject(new CortexUnreachableError("the connection closed", true));
    waiting.clear();
    on?.end();
  }

  return {
    connected: () => welcomed !== null && socket !== null,

    connect() {
      drop();
      return new Promise<void>((resolve, reject) => {
        const on: MemorySocket = new MemorySocket((bytes) => {
          const frame = decodeFrame(BoardFrame, bytes);
          if (!frame) return on.terminate();
          const { head, body } = frame;
          if (head.type === "welcome") {
            welcomed = {
              board: head.board,
              asks: head.asks === true,
              choosesBoard: head.choosesBoard === true,
              epoch: head.epoch ?? null,
            };
            last = welcomed;
            downSince = null;
            toBoard(on, { type: "heartbeat", status: "ready" });
            resolve();
          } else if (head.type === "refused") {
            reject(new Error(head.message));
          } else if (head.type === "answer") {
            const ask = waiting.get(head.id);
            if (!ask) return;
            waiting.delete(head.id);
            if (!head.ok) return ask.reject(new Error(head.error ?? "The server refused"));
            ask.resolve(body.length === 0 ? null : JSON.parse(new TextDecoder().decode(body)));
          } else {
            void answer(on, head, body).catch(() => on.terminate());
          }
        });
        on.once("close", () => {
          if (socket === on) drop();
          reject(new Error("The board closed the connection before letting the machine in"));
        });
        socket = on;
        board.integrations.fleet.acceptConnection(device, on as unknown as WebSocket);
      });
    },

    drop,

    board: () => last?.board ?? null,

    offersAsks: () => last?.asks === true,

    askAnyway(method, params) {
      const on = socket;
      if (!on) return Promise.reject(new Error("not connected"));
      const id = ++lastAsk;
      return new Promise<unknown>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        toBoard(on, { type: "ask", id, board: null, method }, new TextEncoder().encode(JSON.stringify(params ?? null)));
      });
    },

    cortex() {
      if (!last?.asks) return null;
      return {
        url: "https://cortex.test",
        board: last.board,
        downSince: () => downSince,
        // The test connects it when it wants to: nothing is waited for.
        ready: () => Promise.resolve(socket !== null && welcomed?.asks === true),
        // Files go beside the connection, which a test of them opens for real.
        fetch: () => Promise.reject(new CortexUnreachableError("https://cortex.test can't be reached right now")),
        connection: () => 0,
        choosesBoard: () => (socket && welcomed?.asks ? welcomed.choosesBoard : null),
        epoch: () => (socket ? (welcomed?.epoch ?? null) : null),
        ask(method, params) {
          const on = socket;
          if (!on || !welcomed?.asks)
            return Promise.reject(new CortexUnreachableError("https://cortex.test can't be reached right now"));
          const id = ++lastAsk;
          return new Promise<unknown>((resolve, reject) => {
            waiting.set(id, { resolve, reject });
            toBoard(
              on,
              { type: "ask", id, board: null, method },
              new TextEncoder().encode(JSON.stringify(params ?? null)),
            );
          });
        },
      };
    },
  };
}
