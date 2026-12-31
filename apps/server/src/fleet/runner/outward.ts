import { WebSocket } from "ws";
import {
  BoardFrame,
  FLEET_CONNECT_PATH,
  FLEET_DESCRIPTOR_PATH,
  HEARTBEAT_EVERY_MS,
  MACHINE_PROTOCOL_VERSION,
  MAX_FLEET_BODY_BYTES,
  MAX_FLEET_FRAME_BYTES,
  machineProtocolCompatible,
  servedOverConnection,
  type ApiErrorBody,
  type MachineFrame,
  type MachineLoad,
  type OutwardStatus,
  type PairedBoard,
} from "@repo/contracts";
import { safeBoardAddresses } from "../shared/addresses.ts";
import { track } from "../../integrations/loopMonitor.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import { credentialId, type ConnectionFile, type StoredConnection } from "./connectionFile.ts";
import { CortexUnreachableError } from "./cortexLink.ts";
import type { CallTerms } from "./heldAsk.ts";
import { retryDelayMs } from "../shared/retry.ts";
import { PING_EVERY_MS, bytesOf, decodeFrame, encodeFrame, keepAlive } from "../shared/socket.ts";

// The runner's end of the connection it opens to its board (docs/features/fleet.md#a-machine-that-connects-by-itself,
// ADR 0027): opened with the machine's credential, kept open, and opened again when it drops. The board's calls come in
// over it and are answered by the runner's own app. To a Cortex, the runner asks over it too (ADR 0042): its agents'
// calls and what its work needs of a task, which it keeps no copy of.

/** The pairing a call over the connection counts as. There is no token behind it: the connection is the credential. */
export const CONNECTION_PAIRING_ID = "connection";

/** The board a call over the connection came from (guard.ts), and since when this machine has worked for it. */
export interface MachinePairing {
  tokenId: string;
  board: PairedBoard;
  pairedAt: string;
  lastUsedAt: string | null;
  /** The number Cortex gave the connection the call came over (ADR 0048); missing before the welcome said one. */
  epoch?: number;
}

/** How often the file is looked at, so that `connect` and `connect stop` need no restart. */
const FILE_CHECK_MS = 2_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A connection that lasted this long counts as one that worked: the next one isn't kept waiting for earlier failures. */
const STABLE_AFTER_MS = 60_000;

/** How calls of agents are held while Cortex is away (`ready`). */
export interface HoldTimes {
  /** The longest a call is held, from when the agent made it: under the 60 seconds Codex and Claude Code give one. */
  callMs: number;
  /** Calls are held only while the connection has been down for less: in a long outage each would be slow for nothing. */
  outageMs: number;
  /** Between tries to reconnect while a call is held. */
  retryMs: number;
  /** In a longer outage, how long a call waits for the one try it starts, and how long until a call starts another. */
  lateMs: number;
  lateEveryMs: number;
  /** When a call is answered at the latest, from when the agent made it: still under those 60 seconds. */
  answerMs: number;
  /** The least time an ask is given: with less left before `answerMs`, the call is refused instead of sent. */
  leastAskMs: number;
}
const HOLD: HoldTimes = {
  callMs: 45_000,
  outageMs: 2 * 60_000,
  retryMs: 1_500,
  lateMs: 3_000,
  lateEveryMs: 10_000,
  answerMs: 55_000,
  leastAskMs: 5_000,
};

export interface Outward {
  status(): OutwardStatus;
  /** The board this machine connects to, whether or not it is connected now; null when there is none. */
  board(): PairedBoard | null;
  /**
   * The Cortex this machine works for, as the server last said in its welcome; null when it connects to none, or to a
   * board on a computer, whose tasks it still holds copies of. With since when the connection has been down.
   */
  cortex(): { url: string; board: PairedBoard; downSince: Date | null } | null;
  /**
   * Asks the server for `board` (null: the board it knows the server by), waiting up to `timeoutMs`. Rejects with
   * `CortexUnreachableError` while there is no connection to a server that takes asks, or it drops or doesn't answer in
   * time, and with the server's own refusal otherwise. `chosen`: this machine has the server choose the board of its
   * agents' calls first, so null is never answered by another board than the one meant.
   */
  ask(board: string | null, method: string, params: unknown, timeoutMs: number, chosen?: boolean): Promise<unknown>;
  /** `CortexLink.fetch`: at the address its connection is open to, with the credential that opened it. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Holds an agent's call while the server is away for a short time: `CortexLink.ready`. */
  ready(startedAt: number, signal?: AbortSignal): Promise<boolean>;
  /** Which connection file it follows, counted: another one after `connect` or `connect stop`, not after a drop. */
  connection(): number;
  /** What holds for a call an agent makes now (`asAgentCall`). */
  callTerms(): CallTerms;
  /** Whether the server connected now answers which board a call is for (`chooseBoard`); null while none takes asks. */
  choosesBoard(): boolean | null;
  /**
   * The number Cortex gave the connection that is open and let in now (ADR 0048); null while there is none, or the
   * server gave none. A start grant asked over one holds only while it is still this.
   */
  epoch(): number | null;
  /**
   * Asks the server for no new work on this machine for the next `ms`, or takes that back with null (ADR 0058). Said at
   * once, and again as each connection opens.
   */
  hold(ms: number | null): void;
  /** The board ended it: connects to no board from here on. */
  forget(): void;
  /** Ended on this machine: forgets the board and hangs up at once. */
  disconnect(): void;
  start(): void;
  close(): void;
}

export interface OutwardDeps {
  file: ConnectionFile;
  /** Answers a call of the board's as the runner's own app does, marked as coming from `pairing` (guard.ts). */
  serve: (request: Request, pairing: MachinePairing) => Promise<Response>;
  resolve?: (hostname: string) => Promise<string[]>;
  retryDelay?: (failures: number) => number;
  hold?: Partial<HoldTimes>;
  fileCheckMs?: number;
  pingEveryMs?: number;
  heartbeatEveryMs?: number;
  /** How busy this machine is, sent with each heartbeat (fleet/runner/load.ts); null when it can't say. */
  load?: () => MachineLoad | null;
  log?: Logger;
}

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** An agent's call held until the connection is back. */
interface Held {
  settle: (ready: boolean) => void;
  /** In a long outage: it waits for one try, not for as many as it takes. */
  late: boolean;
}

/** The credential itself was turned down, which trying again soon won't change. */
class RefusedError extends Error {}

const errorAnswer = (status: number, code: ApiErrorBody["error"]["code"], message: string): Response =>
  Response.json({ error: { code, message } } satisfies ApiErrorBody, { status });

const pairingWith = (board: PairedBoard, epoch?: number): MachinePairing => ({
  tokenId: CONNECTION_PAIRING_ID,
  board,
  pairedAt: new Date().toISOString(),
  lastUsedAt: null,
  ...(epoch === undefined ? {} : { epoch }),
});

export function createOutward(deps: OutwardDeps): Outward {
  const log = deps.log ?? console;
  const retryDelay = deps.retryDelay ?? retryDelayMs;
  const hold: HoldTimes = { ...HOLD, ...deps.hold };
  let target: StoredConnection | null = null;
  let socket: WebSocket | null = null;
  let state: OutwardStatus["state"] = "off";
  let error: string | null = null;
  let retryAt: number | null = null;
  let since: string | null = null;
  let failures = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  let fileTimer: NodeJS.Timeout | null = null;
  let closed = false;
  /** Raised with every change of what to connect to, so a try for an earlier one knows it is over. */
  let generation = 0;
  let connections = 0;
  let forgotten = false;
  let saidError: string | null = null;
  /** Since when no connection has been open: this runner's start, until its first one. */
  let downSince: Date | null = new Date();
  /** The open connection's asks, while it is to a server that takes them. */
  let asker: { ws: WebSocket; lastId: number; waiting: Map<number, Waiting>; choosesBoard: boolean } | null = null;
  /** The socket of a server on another protocol, which nothing is asked of until one of the two is updated. */
  let otherProtocol: WebSocket | null = null;
  /** The socket let in now, with the number its welcome gave it. */
  let live: { ws: WebSocket; epoch: number | null; origin: string; token: string } | null = null;

  /** In the order they came, which is the order they are let go in. */
  const held = new Set<Held>();
  /** When the last try failed, and whether the server turned this machine down then. */
  let failed: { at: number; refused: boolean } | null = null;
  /** While the machine wants no new work (`hold`). */
  let holding: NodeJS.Timeout | null = null;
  /** Sends a heartbeat now, over the connection that is let in. */
  let beatNow = () => {};
  /** When a call last started a try in a long outage. */
  let lateTryAt = -Infinity;
  /** Whether that try has failed. The times alone don't say: a refused one can fail in the millisecond it began. */
  let lateTryFailed = false;

  /** Lets go of the held calls, or of those `which` names. */
  const letGo = (ready: boolean, which: (call: Held) => boolean = () => true) => {
    for (const call of held) if (which(call)) call.settle(ready);
  };

  const retryIn = (delay: number) => {
    retryAt = Date.now() + delay;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void connect(), delay).unref();
  };

  const read = (): StoredConnection | null => {
    try {
      return deps.file.read();
    } catch (cause) {
      const why = `Its connection file can't be read: ${messageOf(cause)}`;
      if (error !== why) log.warn(`[fleet] ${why}`);
      error = why;
      return target;
    }
  };

  const fail = (cause: unknown) => {
    const refused = cause instanceof RefusedError;
    // The tries made for held calls come close together, and must not make the ones after them rarer.
    const forCalls = held.size > 0;
    failed = { at: Date.now(), refused };
    lateTryFailed = true;
    letGo(false, (call) => refused || call.late);
    if (!forCalls || failures === 0) failures += 1;
    error = messageOf(cause);
    since = null;
    state = "waiting";
    const usual = refused ? Math.max(retryDelay(failures), retryDelay(Infinity)) : retryDelay(failures);
    // Said once per reason: a board that is off for the night isn't news every five minutes.
    if (saidError !== error) log.warn(`[fleet] not connected to ${target?.url ?? "a board"}: ${error}`);
    saidError = error;
    retryIn(held.size > 0 ? Math.min(usual, hold.retryMs) : usual);
  };

  /** Answers one call. `pairing` is null until the board has said who it is; till then it may only ask who this is. */
  async function answer(
    ws: WebSocket,
    frame: Extract<BoardFrame, { type: "request" }>,
    body: Uint8Array,
    to: StoredConnection,
    pairing: MachinePairing | null,
  ): Promise<void> {
    const { pathname, search, host } = new URL(frame.path, "http://machine.invalid");
    let res: Response;
    const allowed = pairing ? servedOverConnection(pathname) : pathname === FLEET_DESCRIPTOR_PATH;
    if (host !== "machine.invalid" || !allowed) {
      res = errorAnswer(404, "NOT_FOUND", `A machine doesn't answer ${frame.path} over its connection`);
    } else {
      const bodyless = frame.method === "GET" || body.length === 0;
      const request = new Request(`http://127.0.0.1${pathname}${search}`, {
        method: frame.method,
        headers: frame.headers,
        // A copy, as the body is a view of the socket's buffer.
        ...(bodyless ? {} : { body: new Uint8Array(body) }),
      });
      try {
        res = await deps.serve(request, pairing ?? pairingWith(to.board));
      } catch (cause) {
        log.warn(`[fleet] ${frame.method} ${pathname} failed: ${messageOf(cause)}`);
        res = errorAnswer(500, "INTERNAL", "The machine failed to answer");
      }
    }
    let bytes = new Uint8Array(await res.arrayBuffer());
    let { status } = res;
    if (bytes.length > MAX_FLEET_BODY_BYTES) {
      status = 500;
      bytes = new Uint8Array(
        await errorAnswer(status, "INTERNAL", "The answer is too large to send over the connection").arrayBuffer(),
      );
    }
    if (ws.readyState !== ws.OPEN) return;
    const head: MachineFrame = { type: "response", id: frame.id, status, headers: Object.fromEntries(res.headers) };
    ws.send(encodeFrame(head, bytes));
  }

  /** One socket to `origin`, from opening it to its end. Resolves once it has closed after the board let it in. */
  function session(origin: string, to: StoredConnection, mine: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${origin.replace(/^http/, "ws")}${FLEET_CONNECT_PATH}`, {
        headers: { authorization: `Bearer ${to.token}` },
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: MAX_FLEET_FRAME_BYTES,
        perMessageDeflate: false,
      });
      socket = ws;
      let pairing: MachinePairing | null = null;
      let refusal: string | null = null;
      let failure: Error | null = null;
      keepAlive(ws, deps.pingEveryMs ?? PING_EVERY_MS);
      ws.on("unexpected-response", (request, response) => {
        const { statusCode } = response;
        failure =
          statusCode === 401
            ? new RefusedError(
                `The board doesn't accept this machine's credential any more. Choose Add machine there and paste the line it shows on this machine.`,
              )
            : new Error(`${origin} answered ${statusCode ?? "nothing"} instead of opening a connection`);
        // Listening for it leaves ending the request to us; `ws` then reports the socket closed.
        request.destroy();
        ws.terminate();
      });
      ws.on("error", (cause) => {
        failure ??= new Error(`Nothing answers at ${origin}: ${messageOf(cause)}`);
      });
      ws.on("message", (data) => {
        const frame = decodeFrame(BoardFrame, bytesOf(data));
        if (!frame) return ws.terminate();
        const { head, body } = frame;
        if (head.type === "refused") {
          refusal = head.message;
        } else if (head.type === "answer") {
          settleAsk(ws, head, body);
        } else if (head.type === "welcome") {
          if (mine !== generation) return ws.terminate();
          // `connect stop` (or a new credential) since this was opened, before the next look at the file: the welcome
          // is the old connection's, and taking it would write back the file that was just removed.
          const now = read();
          if (now?.url !== to.url || now?.token !== to.token) {
            ws.terminate();
            return checkFile();
          }
          pairing = pairingWith(head.board, head.epoch);
          live = { ws, epoch: head.epoch ?? null, origin, token: to.token };
          const compatible = machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, head.protocolVersion);
          // A server of another protocol may not say what it is the way this one reads it: what the machine knew of it
          // stands, never forgotten until its update.
          welcomed(to, head.board, head.protocolVersion, head.asks === true || (!compatible && to.cortex === true));
          // A server of another protocol is only there to be updated (or to update this machine): nothing is asked of it.
          otherProtocol = compatible ? null : ws;
          if (head.asks === true && compatible) {
            asker = { ws, lastId: 0, waiting: new Map(), choosesBoard: head.choosesBoard === true };
          }
          beat(ws);
          letGo(asker?.ws === ws);
        } else {
          answer(ws, head, body, to, pairing)
            // The board may have just ended it, which the answer to that had to go out before.
            .then(() => (forgotten ? checkFile() : undefined))
            .catch(() => ws.terminate());
        }
      });
      ws.once("close", () => {
        if (socket === ws) socket = null;
        if (otherProtocol === ws) otherProtocol = null;
        if (live?.ws === ws) live = null;
        if (pairing) downSince = new Date();
        if (asker?.ws === ws) {
          const waiting = [...asker.waiting.values()];
          asker = null;
          for (const ask of waiting) {
            clearTimeout(ask.timer);
            ask.reject(new CortexUnreachableError(`the connection to ${to.url} closed before it answered`, true));
          }
        }
        if (refusal !== null) reject(new RefusedError(refusal));
        else if (pairing) resolve();
        else reject(failure ?? new Error(`${origin} closed the connection before letting this machine in`));
      });
    });
  }

  /**
   * Says once a minute that this machine is online and ready for work, for as long as `ws` is open. A ping only shows the
   * socket is; this comes from the server itself, so one that hangs goes quiet (docs/features/fleet.md#disconnected-machines).
   */
  function beat(ws: WebSocket): void {
    const say = () => {
      if (ws.readyState !== ws.OPEN) return;
      const load = deps.load?.() ?? null;
      ws.send(
        encodeFrame({
          type: "heartbeat",
          status: "ready",
          ...(load ? { load } : {}),
          ...(holding ? { held: true } : {}),
        } satisfies MachineFrame),
      );
    };
    const tracked = () => track("heartbeat", say);
    beatNow = tracked;
    tracked();
    const timer = setInterval(tracked, deps.heartbeatEveryMs ?? HEARTBEAT_EVERY_MS).unref();
    ws.once("close", () => clearInterval(timer));
  }

  /** The server's answer to one of this machine's asks. One nobody waits for any more is dropped. */
  function settleAsk(ws: WebSocket, head: Extract<BoardFrame, { type: "answer" }>, body: Uint8Array): void {
    if (asker?.ws !== ws) return;
    const ask = asker.waiting.get(head.id);
    if (!ask) return;
    asker.waiting.delete(head.id);
    clearTimeout(ask.timer);
    if (!head.ok) return ask.reject(new Error(head.error ?? "The server refused"));
    try {
      ask.resolve(body.length === 0 ? null : JSON.parse(new TextDecoder().decode(body)));
    } catch {
      ask.reject(new Error("The server's answer couldn't be read"));
    }
  }

  function welcomed(to: StoredConnection, board: PairedBoard, protocolVersion: number, cortex: boolean): void {
    state = "connected";
    failed = null;
    error = null;
    saidError = null;
    retryAt = null;
    since = new Date().toISOString();
    downSince = null;
    if (board.instanceId !== to.board.instanceId || board.name !== to.board.name || (to.cortex ?? false) !== cortex) {
      // Renamed, or a Cortex restored into a new home: the credential it accepted says it is the same one.
      target = { ...to, board, cortex };
      // Kept in memory if the file can't take it (Windows couldn't make it private, say): a throw here would end the
      // process from inside the socket's callback, and the same file would end the next one too.
      try {
        deps.file.write(target);
      } catch (cause) {
        log.warn(
          `[fleet] couldn't save what ${board.name} said about itself, so it lasts until a restart: ${messageOf(cause)}`,
        );
      }
    }
    logInfo(log, "fleet", `connected to ${board.name} at ${to.url}`);
    if (!machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, protocolVersion)) {
      log.warn(
        `[fleet] ${board.name} speaks machine protocol ${protocolVersion} and this machine ${MACHINE_PROTOCOL_VERSION}; the older one needs an update`,
      );
    }
  }

  async function connect(): Promise<void> {
    const to = target;
    if (closed || !to) return;
    const mine = ++generation;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    state = "connecting";
    retryAt = null;
    const startedAt = Date.now();
    try {
      const origins = await safeBoardAddresses(to.url, deps.resolve);
      for (const [i, origin] of origins.entries()) {
        if (mine !== generation) return;
        try {
          await session(origin, to, mine);
          break;
        } catch (cause) {
          if (i === origins.length - 1 || cause instanceof RefusedError) throw cause;
        }
      }
      if (mine !== generation) return;
      if (Date.now() - startedAt > STABLE_AFTER_MS) failures = 0;
      fail(new Error("The connection closed"));
    } catch (cause) {
      if (mine === generation) fail(cause);
    }
  }

  /** Follows the file: connects to a board it names now, and lets go of one it no longer does. */
  function checkFile(): void {
    if (closed) return;
    const next = read();
    if (next?.url === target?.url && next?.token === target?.token) return;
    target = next;
    forgotten = false;
    generation += 1;
    connections += 1;
    // What is held was for the server it no longer connects to.
    letGo(false);
    failed = null;
    failures = 0;
    error = null;
    saidError = null;
    retryAt = null;
    since = null;
    downSince = new Date();
    state = "off";
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    socket?.close(1000);
    socket = null;
    if (next) void connect();
    else logInfo(log, "fleet", "connects to no board any more");
  }

  return {
    status: () => ({
      state,
      url: target?.url ?? null,
      credential: target ? credentialId(target.token) : null,
      board: target?.board ?? null,
      error,
      retryAt: retryAt === null ? null : new Date(retryAt).toISOString(),
      since,
    }),
    board: () => target?.board ?? null,
    cortex: () => (target?.cortex ? { url: target.url, board: target.board, downSince } : null),
    ask(board, method, params, timeoutMs, chosen = false) {
      const open = asker;
      if (!open && otherProtocol && otherProtocol === socket && socket.readyState === socket.OPEN) {
        return Promise.reject(
          new CortexUnreachableError(
            `${target?.board.name ?? "The server"} speaks another machine protocol: this machine or it needs an update first`,
          ),
        );
      }
      if (!open || open.ws.readyState !== open.ws.OPEN) {
        return Promise.reject(new CortexUnreachableError(`${target?.url ?? "The server"} can't be reached right now`));
      }
      const body = new TextEncoder().encode(JSON.stringify(params ?? null));
      if (body.length > MAX_FLEET_BODY_BYTES)
        return Promise.reject(new Error("That is too large to send to the server"));
      const id = ++open.lastId;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          open.waiting.delete(id);
          reject(
            new CortexUnreachableError(
              `${target?.url ?? "the server"} didn't answer within ${Math.round(timeoutMs / 1000)} seconds`,
              true,
            ),
          );
        }, timeoutMs);
        timer.unref();
        open.waiting.set(id, { resolve, reject, timer });
        const head: MachineFrame = { type: "ask", id, board, method, ...(chosen ? { chosen } : {}) };
        open.ws.send(encodeFrame(head, body));
      });
    },
    fetch(path, init = {}) {
      if (live?.ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new CortexUnreachableError(`${target?.url ?? "The server"} can't be reached right now`));
      }
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${live.token}`);
      // The credential goes to the address that took it, and nowhere that sends it on to.
      return fetch(`${live.origin}${path}`, { ...init, headers, redirect: "error" });
    },
    ready(startedAt, signal) {
      const now = Date.now();
      const until = startedAt + hold.callMs;
      if (closed || !target || signal?.aborted) return Promise.resolve(false);
      if (asker?.ws.readyState === WebSocket.OPEN) return Promise.resolve(true);
      if (until <= now) return Promise.resolve(false);
      // Connected to a server that takes no asks, or turned down by it: waiting changes neither.
      if (live?.ws.readyState === WebSocket.OPEN || failed?.refused) return Promise.resolve(false);
      const late = downSince !== null && now - downSince.getTime() >= hold.outageMs;
      if (late && now - lateTryAt >= hold.lateEveryMs) {
        lateTryAt = now;
        lateTryFailed = false;
      }
      const end = Math.min(until, late ? lateTryAt + hold.lateMs : (downSince?.getTime() ?? now) + hold.outageMs);
      // A call in this outage has just tried.
      if (end <= now || (late && failed !== null && lateTryFailed)) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const call: Held = {
          late,
          settle: (ready) => {
            held.delete(call);
            clearTimeout(timer);
            signal?.removeEventListener("abort", stop);
            resolve(ready);
          },
        };
        const stop = () => call.settle(false);
        const timer = setTimeout(stop, end - now).unref();
        signal?.addEventListener("abort", stop, { once: true });
        held.add(call);
        // Sooner than its next try would be; one that is being made is everybody's.
        const next = late ? now : Math.max(now, (failed?.at ?? 0) + hold.retryMs);
        if (state === "waiting" && retryAt !== null && next < retryAt) retryIn(next - now);
      });
    },
    connection: () => connections,
    callTerms: () => ({ connection: connections, answerMs: hold.answerMs, leastAskMs: hold.leastAskMs }),
    choosesBoard: () => asker?.choosesBoard ?? null,
    epoch: () => (live && live.ws.readyState === live.ws.OPEN && live.ws === socket ? live.epoch : null),
    hold(ms) {
      const was = holding !== null;
      if (holding) clearTimeout(holding);
      holding = null;
      if (ms !== null) {
        holding = setTimeout(() => {
          holding = null;
          beatNow();
        }, ms).unref();
      }
      if (was !== (holding !== null)) beatNow();
    },
    forget() {
      deps.file.remove();
      forgotten = true;
    },
    disconnect() {
      deps.file.remove();
      checkFile();
    },
    start() {
      checkFile();
      fileTimer = setInterval(
        () => track("connection file check", checkFile),
        deps.fileCheckMs ?? FILE_CHECK_MS,
      ).unref();
    },
    close() {
      closed = true;
      generation += 1;
      letGo(false);
      if (fileTimer) clearInterval(fileTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (holding) clearTimeout(holding);
      socket?.terminate();
      socket = null;
    },
  };
}
