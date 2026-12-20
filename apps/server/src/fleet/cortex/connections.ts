import type { WebSocket } from "ws";
import {
  FLEET_DESCRIPTOR_PATH,
  MACHINE_PROTOCOL_VERSION,
  machineProtocolCompatible,
  MAX_FLEET_BODY_BYTES,
  SERVER_LAUNCHER_NAME,
  MachineFrame,
  type BoardFrame,
  type Device,
  type MachineDescriptor,
  type MachineLoad,
  type PairedBoard,
} from "@repo/contracts";
import { messageOf, logInfo, type Logger } from "../../integrations/util.ts";
import { PING_EVERY_MS, bytesOf, decodeFrame, encodeFrame, keepAlive } from "../shared/socket.ts";
import type { RouteHandle } from "./tunnel.ts";

// The connections machines opened to this board (docs/features/fleet.md#a-machine-that-connects-by-itself, ADR 0027).
// Each is a route like any other: the fleet client's requests go out over it by its address, `connection://<device id>`.

const SCHEME = "connection://";
export const connectionUrl = (deviceId: string): string => `${SCHEME}${deviceId}`;
/** The device a connection's address names; null for any other address. */
export const connectionDevice = (url: string): string | null =>
  url.startsWith(SCHEME) ? url.slice(SCHEME.length) : null;

/** How long a machine gets to say who it is once it has connected. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** How long the losses a machine is owed get to reach it as it connects, and the wait before they are sent again. */
const REVOKE_TIMEOUT_MS = 30_000;
const REVOKE_RETRY_MS = 10_000;

/**
 * What a request's `beforeWrite` threw: it was never written, so it can't have arrived. Carries the throw as `cause`, for
 * the caller to tell from a connection that failed.
 */
export class NotSentError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "NotSentError";
  }
}

/** A request the machine didn't answer in time: slow, not refused. */
class NoAnswerError extends Error {}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export interface MachineConnections {
  /** Takes over a socket the guard let in for `device`: asks who it is and makes it the machine's route. */
  accept(device: Pick<Device, "id" | "name">, socket: WebSocket): Promise<void>;
  /** A request to the machine connected as `deviceId`. Rejects when it isn't, or the connection drops before it answers. */
  request(
    deviceId: string,
    path: string,
    init: RequestInit,
    timeoutMs: number,
    /**
     * Asked last, in the same turn as the frame is written: a throw (`NotSentError`) sends nothing. For a check that
     * mustn't fall behind anything the request awaits first (the dispatch fence).
     */
    beforeWrite?: () => void,
  ): Promise<Response>;
  /** Whether the machine with this credential is connected now. */
  connected(deviceId: string): boolean;
  /** The connection as a route. Throws when the machine isn't connected. */
  open(deviceId: string): RouteHandle;
  /** Closes the device's connection, telling the machine why. */
  drop(deviceId: string, why: string): void;
  /**
   * Since when the device has had no connection here: stamped as its live one closes, cleared as one joins (ADR 0048).
   * Null while it is connected, and for one not connected since this server started. One per device, for every board.
   */
  awaySince(deviceId: string): Date | null;
  close(): void;
}

export interface ConnectionsDeps {
  /** Who the board is to the machine that just said who it is. */
  board: (device: Pick<Device, "id" | "name">, descriptor: MachineDescriptor) => PairedBoard;
  /** Whether the credential still stands: asked before each request and with each ping, since revoking is elsewhere. */
  active: (deviceId: string) => boolean;
  /** Reads a descriptor answer; throws for one that isn't a runner's of ours. */
  readDescriptor: (res: Response, from: string) => Promise<MachineDescriptor>;
  /**
   * Whether this machine may connect with this credential: throws the sentence to refuse it with. Called before the
   * connection takes the place of an earlier one.
   */
  admit: (device: Pick<Device, "id" | "name">, descriptor: MachineDescriptor) => void;
  /** The connection is in place: make it the machine's route and use it. */
  joined: (device: Pick<Device, "id" | "name">, descriptor: MachineDescriptor) => void;
  /** The machine connected as `deviceId` said it is online and ready. Not called for a connection another one replaced. */
  heartbeat?: (deviceId: string, load: MachineLoad | null) => void;
  /**
   * The next connection's number (ADR 0048): never one given before, this server's restarts included, so a grant asked
   * over an earlier connection never passes for one of this. Left out, numbers count on from the clock.
   */
  nextEpoch?: () => number;
  /**
   * Tells the machine every loss it is owed, over the connection that just joined, before any start grant on it is
   * answered (ADR 0048): resolves once the machine has kept them all. `send` goes over that connection only. Asked
   * again after a failure while the connection lasts.
   */
  revoke?: (
    device: Pick<Device, "id" | "name">,
    descriptor: MachineDescriptor,
    send: (path: string, init: RequestInit, timeoutMs: number) => Promise<Response>,
  ) => Promise<void>;
  /** How long after a failed `revoke` it is asked again; for tests. */
  revokeRetryMs?: number;
  /**
   * Answers what the machine asks for `board` (null: the board it knows the server by), on a Cortex (ADR 0042): its
   * result, or a throw with why not. Left out, the machine is told it takes no asks.
   */
  ask?: (machine: MachineAsker, board: string | null, method: string, params: unknown) => Promise<unknown>;
  pingEveryMs?: number;
  /** How long a machine has to say who it is once connected (HANDSHAKE_TIMEOUT_MS); for tests. */
  handshakeTimeoutMs?: number;
  log?: Logger;
}

/** Who asks: the device whose credential opened the connection, and the machine it said it is. */
export interface MachineAsker {
  device: Pick<Device, "id" | "name">;
  instanceId: string;
  /** The connection the ask came over (ADR 0048). */
  connection: AskedOver;
}

/** The connection an ask came over: its number, and whether the machine has kept every loss it was owed on it yet. */
export interface AskedOver {
  epoch: number;
  /** True once `revoke` resolved for this connection; a start grant waits for it. */
  revoked(): boolean;
  /** Whether it is still the device's live connection. */
  live(): boolean;
}

/** One socket, with the requests waiting for an answer on it. */
interface Connection {
  send(path: string, init: RequestInit, timeoutMs: number, beforeWrite?: () => void): Promise<Response>;
  end(why: string | null): void;
  /** Resolves with why, in a sentence, once the socket has closed. */
  ended: Promise<string>;
}

function createConnection(
  socket: WebSocket,
  onHeartbeat: (load: MachineLoad | null) => void,
  onAsk: (head: Extract<MachineFrame, { type: "ask" }>, body: Uint8Array) => void,
): Connection {
  let lastId = 0;
  const waiting = new Map<number, { resolve: (res: Response) => void; reject: (error: Error) => void }>();
  const write = (head: BoardFrame, body?: Uint8Array) => socket.send(encodeFrame(head, body));

  socket.on("message", (data) => {
    const frame = decodeFrame(MachineFrame, bytesOf(data));
    // Nothing else is a machine's to send; one that does isn't speaking our protocol.
    if (!frame) return socket.terminate();
    if (frame.head.type === "heartbeat") return onHeartbeat(frame.head.load ?? null);
    if (frame.head.type === "ask") return onAsk(frame.head, frame.body);
    const { id, status, headers } = frame.head;
    const call = waiting.get(id);
    // Its asker gave up waiting.
    if (!call) return;
    waiting.delete(id);
    // A copy: the body is a view of the socket's buffer, and these statuses can't have one at all.
    const body = [204, 205, 304].includes(status) ? null : new Uint8Array(frame.body);
    call.resolve(new Response(body, { status, headers }));
  });
  // `ws` closes the socket after an error; without a listener it would end the process.
  socket.on("error", () => {});
  const ended = new Promise<string>((resolve) => {
    socket.once("close", () => {
      for (const { reject } of waiting.values()) reject(new Error("The connection closed before the machine answered"));
      waiting.clear();
      resolve("The machine's connection closed");
    });
  });

  return {
    async send(path, init, timeoutMs, beforeWrite) {
      const method = (init.method ?? "GET").toUpperCase();
      if (!METHODS.has(method)) throw new Error(`${method} can't be sent to a machine`);
      const headers = new Headers(init.headers);
      // The connection is the credential; a token for another way in has no business on it.
      headers.delete("authorization");
      const body = init.body == null ? undefined : new Uint8Array(await new Response(init.body).arrayBuffer());
      if (body && body.length > MAX_FLEET_BODY_BYTES) throw new Error("That is too large to send to a machine");
      if (socket.readyState !== socket.OPEN) throw new Error("The connection is closed");
      try {
        beforeWrite?.();
      } catch (error) {
        throw new NotSentError(error);
      }
      const id = ++lastId;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new NoAnswerError(`The machine didn't answer within ${Math.round(timeoutMs / 1000)} seconds`));
        }, timeoutMs);
        timer.unref();
        waiting.set(id, {
          resolve: (res) => (clearTimeout(timer), resolve(res)),
          reject: (error) => (clearTimeout(timer), reject(error)),
        });
        write({ type: "request", id, method: method as "GET", path, headers: Object.fromEntries(headers) }, body);
      });
    },
    end(why) {
      if (socket.readyState !== socket.OPEN) return socket.terminate();
      if (why !== null) write({ type: "refused", message: why });
      socket.close(1000);
      // A peer that is gone never answers the close.
      setTimeout(() => socket.terminate(), 2_000).unref();
    },
    ended,
  };
}

/**
 * Connection numbers from the clock, for a server with nowhere to keep a counter: rising across restarts as long as the
 * clock does. A server that keeps one passes `nextEpoch`.
 */
export function clockEpochs(now: () => number = Date.now): () => number {
  let last = 0;
  return () => (last = Math.max(last + 1, now()));
}

/**
 * Connection numbers counted in a settings store (ADR 0048), so they keep rising across restarts whatever the clock
 * does. `write` makes the read and the write one transaction.
 */
export function storedEpochs(
  settings: { get(key: string): unknown; set(key: string, value: unknown): void },
  write: <T>(run: () => T) => T,
): () => number {
  return () =>
    write(() => {
      const stored = settings.get(EPOCH_KEY);
      const next = typeof stored === "number" && Number.isSafeInteger(stored) && stored > 0 ? stored + 1 : 1;
      settings.set(EPOCH_KEY, next);
      return next;
    });
}
const EPOCH_KEY = "fleetConnectionEpoch";

export function createMachineConnections(deps: ConnectionsDeps): MachineConnections {
  const log = deps.log ?? console;
  const nextEpoch = deps.nextEpoch ?? clockEpochs();
  const connected = new Map<string, Connection>();
  /** Per device, since when it has had no connection: stamped as its live one closes, cleared as one joins. */
  const away = new Map<string, Date>();
  /** Every open socket, so closing the server ends one that is still saying who it is too. */
  const sockets = new Set<WebSocket>();
  const REVOKED = "Its credential was revoked.";
  const NOT_IN_TIME = "Its credential was revoked, or ran out before the machine joined.";

  const drop = (deviceId: string, why: string) => {
    const connection = connected.get(deviceId);
    connected.delete(deviceId);
    if (connection) away.set(deviceId, new Date());
    connection?.end(why);
  };
  const current = (deviceId: string): Connection => {
    const connection = connected.get(deviceId);
    if (connection && !deps.active(deviceId)) drop(deviceId, REVOKED);
    const left = connected.get(deviceId);
    if (!left) {
      throw new Error(
        deps.active(deviceId)
          ? "It connects by itself when it is on and online."
          : `${REVOKED} Get a code under Add machine and run \`${SERVER_LAUNCHER_NAME} connect\` on the machine again.`,
      );
    }
    return left;
  };

  /**
   * Sends the machine every loss it is owed over this connection, until it has kept them (`revoke`) or the connection is
   * no longer its live one; `done` then lets start grants on it be answered.
   */
  const tellLosses = async (
    device: Pick<Device, "id" | "name">,
    descriptor: MachineDescriptor,
    connection: Connection,
    socket: WebSocket,
    done: () => void,
  ): Promise<void> => {
    if (!deps.revoke) return done();
    const live = () => connected.get(device.id) === connection && socket.readyState === socket.OPEN;
    for (let failures = 0; live(); failures++) {
      try {
        await deps.revoke(device, descriptor, (path, init, timeoutMs) =>
          connection.send(path, init, Math.min(timeoutMs, REVOKE_TIMEOUT_MS)),
        );
        if (live()) done();
        return;
      } catch (error) {
        if (failures === 0) log.warn(`[fleet] couldn't tell ${descriptor.name} what it lost yet: ${messageOf(error)}`);
        await new Promise((resolve) => setTimeout(resolve, deps.revokeRetryMs ?? REVOKE_RETRY_MS).unref());
      }
    }
  };

  return {
    async accept(device, socket) {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let instanceId: string | null = null;
      let epoch = 0;
      let revoked = false;
      // A machine of another protocol is kept connected only to be told to update: it asks for nothing meanwhile.
      let asksTaken = false;
      const answerAsk = async (head: Extract<MachineFrame, { type: "ask" }>, body: Uint8Array): Promise<void> => {
        let answer: { head: BoardFrame; body?: Uint8Array };
        try {
          // Only from the connection in place, of a credential that still stands: never before the welcome.
          if (!deps.ask) throw new Error("This server doesn't take asks from a machine");
          if (connected.get(device.id) !== connection || instanceId === null || !deps.active(device.id)) {
            throw new Error("This connection isn't let in");
          }
          if (!asksTaken)
            throw new Error("This machine needs an update before its agents can use the board through it");
          const params: unknown = body.length === 0 ? null : JSON.parse(new TextDecoder().decode(body));
          const asked: AskedOver = {
            epoch,
            revoked: () => revoked,
            live: () => connected.get(device.id) === connection && socket.readyState === socket.OPEN,
          };
          const result = await deps.ask({ device, instanceId, connection: asked }, head.board, head.method, params);
          const bytes = new TextEncoder().encode(JSON.stringify(result ?? null));
          if (bytes.length > MAX_FLEET_BODY_BYTES) throw new Error("The answer is too large to send to the machine");
          answer = { head: { type: "answer", id: head.id, ok: true }, body: bytes };
        } catch (error) {
          answer = { head: { type: "answer", id: head.id, ok: false, error: messageOf(error) } };
        }
        if (socket.readyState === socket.OPEN) socket.send(encodeFrame(answer.head, answer.body));
      };
      const connection = createConnection(
        socket,
        (load) => {
          if (connected.get(device.id) === connection && deps.active(device.id)) deps.heartbeat?.(device.id, load);
        },
        (head, body) => void answerAsk(head, body),
      );
      keepAlive(socket, deps.pingEveryMs ?? PING_EVERY_MS, () => {
        if (!deps.active(device.id)) connection.end(connected.get(device.id) === connection ? REVOKED : NOT_IN_TIME);
      });
      let descriptor: MachineDescriptor;
      try {
        const res = await connection.send(FLEET_DESCRIPTOR_PATH, {}, deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
        descriptor = await deps.readDescriptor(res, device.name);
        if (!deps.active(device.id)) throw new Error(NOT_IN_TIME);
        deps.admit(device, descriptor);
      } catch (error) {
        // A machine that was only slow to say who it is (asleep, on a bad network) isn't refused: a refusal has it wait
        // its longest before it tries again, where a closed connection has it try again soon.
        const slow = error instanceof NoAnswerError;
        log.warn(`[fleet] ${slow ? "closed" : "refused"} the connection of ${device.name}: ${messageOf(error)}`);
        connection.end(slow ? null : messageOf(error));
        return;
      }
      if (socket.readyState !== socket.OPEN) return;
      try {
        epoch = nextEpoch();
      } catch (error) {
        log.warn(`[fleet] couldn't number the connection of ${device.name}: ${messageOf(error)}`);
        connection.end(null);
        return;
      }
      asksTaken =
        deps.ask !== undefined && machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, descriptor.protocolVersion);
      socket.send(
        encodeFrame({
          type: "welcome",
          board: deps.board(device, descriptor),
          protocolVersion: MACHINE_PROTOCOL_VERSION,
          // Says this is Cortex to every machine, which is how one knows its server (`cortex`), whatever its protocol:
          // a machine of another protocol keeps knowing it while it waits for its update. Its asks are refused above.
          ...(deps.ask ? { asks: true } : {}),
          epoch,
        }),
      );
      const earlier = connected.get(device.id);
      connected.set(device.id, connection);
      away.delete(device.id);
      instanceId = descriptor.instanceId;
      // The machine lost the earlier one before the board did: its own end is closed already.
      earlier?.end(null);
      void (async () => {
        await connection.ended;
        if (connected.get(device.id) !== connection) return;
        connected.delete(device.id);
        away.set(device.id, new Date());
        logInfo(log, "fleet", `${descriptor.name} disconnected`);
      })();
      logInfo(log, "fleet", `${descriptor.name} connected`);
      deps.joined(device, descriptor);
      void tellLosses(device, descriptor, connection, socket, () => {
        revoked = true;
      });
    },

    request: async (deviceId, path, init, timeoutMs, beforeWrite) =>
      current(deviceId).send(path, init, timeoutMs, beforeWrite),

    connected: (deviceId) => connected.has(deviceId) && deps.active(deviceId),

    open(deviceId) {
      const connection = current(deviceId);
      return {
        url: connectionUrl(deviceId),
        // Not the socket: the machine keeps it open for when this route is wanted again.
        close: () => {},
        ended: connection.ended,
      };
    },

    drop,

    awaySince: (deviceId) => (connected.has(deviceId) ? null : (away.get(deviceId) ?? null)),

    close() {
      connected.clear();
      for (const socket of sockets) socket.terminate();
      sockets.clear();
    },
  };
}
