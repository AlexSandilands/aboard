import { z } from "zod";
import { splitBoardPath } from "../boards.ts";
import { FLEET_JOIN_PATH } from "./fleetJoin.ts";
import { FLEET_DESCRIPTOR_PATH, FLEET_UPDATE_PATH, PairedBoard } from "./fleet.ts";
import { MachineLoad } from "./machinePick.ts";

// The connection a machine opens to its board (docs/features/fleet.md#a-machine-that-connects-by-itself, ADR 0027): one
// WebSocket, over which the board sends the Fleet calls it would otherwise make over http.

/**
 * On a board and a cloud server. With an upgrade it becomes the connection; a plain GET answers `FleetConnectInfo`, which
 * is how a machine checks an address and a credential before it keeps them.
 */
export const FLEET_CONNECT_PATH = "/fleet/connect";

/** The most the body of one call or answer may hold: a session's transcript or a pasted image with room to spare, and a bound on what a peer can buffer. */
export const MAX_FLEET_BODY_BYTES = 128 * 1024 * 1024;

/** The most one message may hold: a body, and room for the head before it. */
export const MAX_FLEET_FRAME_BYTES = MAX_FLEET_BODY_BYTES + 1024 * 1024;

/** `GET /fleet/connect` without an upgrade: whose board this is, and the name its credential was made under. */
export const FleetConnectInfo = z.object({
  /** The product id, so a machine can tell our server from whatever else answers on the address. */
  id: z.string(),
  board: PairedBoard,
  protocolVersion: z.number().int().positive(),
  device: z.object({ id: z.string(), name: z.string() }),
});
export type FleetConnectInfo = z.infer<typeof FleetConnectInfo>;

const FrameId = z.number().int().positive();
const FrameHeaders = z.record(z.string(), z.string());

/**
 * What the board sends: a call for the machine's descriptor, then who it is once it lets the machine in, then its calls.
 * `refused` comes before it closes the connection for a
 * reason the machine's user should read.
 */
export const BoardFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    board: PairedBoard,
    protocolVersion: z.number().int().positive(),
    /**
     * A Cortex answers the machine's asks over the connection, and keeps every task itself: the machine keeps no copies
     * and passes its agents' calls on (ADR 0042). Missing from a board, and from a server before it. Also how the machine
     * knows its server is Cortex, so Cortex sends it to a machine of another protocol too, whose asks it refuses.
     */
    asks: z.boolean().optional(),
    /** It answers `chooseBoard`. Missing from a Cortex before it, whose machines pick a call's board by themselves. */
    choosesBoard: z.boolean().optional(),
    /**
     * This connection's number, which Cortex never gives twice, restarts included (ADR 0048). A start grant asked over
     * the connection holds only while it is the machine's live one. Missing from a board before the start lease.
     */
    epoch: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal("refused"), message: z.string() }),
  z.object({
    type: z.literal("request"),
    id: FrameId,
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().startsWith("/"),
    headers: FrameHeaders,
  }),
  // The answer to a machine's ask, by its id. The body is the result as JSON when `ok`; `error` says why not otherwise.
  z.object({ type: z.literal("answer"), id: FrameId, ok: z.boolean(), error: z.string().optional() }),
]);
export type BoardFrame = z.infer<typeof BoardFrame>;

/** How often a connected machine says it is there and ready. */
export const HEARTBEAT_EVERY_MS = 60_000;

/** A board hears nothing from a machine for this long: it counts as disconnected, and its tasks need a decision. */
export const DISCONNECT_AFTER_MS = 5 * 60_000;

/**
 * What the machine sends: its answer to a call, by the call's id, and every minute that it is online and ready for work.
 * To a server that said it takes them (`asks` in its welcome), also its own asks, each with an id of the machine's and
 * its params as JSON in the body (ADR 0042).
 */
export const MachineFrame = z.discriminatedUnion("type", [
  // `load`: how busy the machine is, for the board's pick on Any machine (ADR 0039). A machine before it sends none, and a
  // board before it ignores it. A reading the board can't read is dropped, never the connection with it.
  z.object({
    type: z.literal("heartbeat"),
    status: z.literal("ready"),
    load: MachineLoad.optional().catch(undefined),
    // `held`: it wants no new work for now, as its server is about to be handed over (ADR 0058). A board before it sends
    // work all the same.
    held: z.boolean().optional().catch(undefined),
  }),
  z.object({
    type: z.literal("response"),
    id: FrameId,
    status: z.number().int().min(200).max(599),
    headers: FrameHeaders,
  }),
  // `board`: the server's id for the board the ask is for; null for the board the machine knows the server by.
  // `chosen`: the machine asks which board an agent's call is for (`chooseBoard`) before it sends it, so null means that
  // board alone, and no other in its place once it is gone. Missing from a machine before `chooseBoard`.
  z.object({
    type: z.literal("ask"),
    id: FrameId,
    board: z.string().nullable(),
    method: z.string().min(1).max(64),
    chosen: z.boolean().optional(),
  }),
]);
export type MachineFrame = z.infer<typeof MachineFrame>;

/**
 * What a machine answers over the connection: the Fleet calls, who it is and its update. Not pairing, which is for a board
 * that has no credential yet, and nothing of the runner's own API. `pathname` as a URL parser gives it, without `..`.
 */
export const servedOverConnection = (pathname: string): boolean => {
  const { board, path } = splitBoardPath(pathname);
  const fleetCall = path.startsWith("/fleet/") && path !== FLEET_CONNECT_PATH && path !== FLEET_JOIN_PATH;
  // A call for one board's store there has the board's id in front (ADR 0038); who it is and its update are the machine's.
  return board ? fleetCall : fleetCall || path === FLEET_DESCRIPTOR_PATH || path === FLEET_UPDATE_PATH;
};

// --- The machine's own side: `<id>-server connect`, and what its local API says of it ---

/** `GET`, on the runner's local API: where it connects to and how that goes. */
export const CONNECTION_PATH = "/api/connection";

/**
 * On the runner itself, for the desktop app that is about to hand it over to the background service or back (ADR 0058):
 * `PUT` holds new work off this machine for `RUNNER_HOLD_MS`, asked again to go on, and answers what still runs here;
 * `DELETE` lets it go.
 */
export const RUNNER_HOLD_PATH = "/api/hold";
/** How long a hold lasts once nobody renews it: an app that ended leaves nothing held. */
export const RUNNER_HOLD_MS = 30_000;

export const RunnerHoldReply = z.object({
  /** Everything stopping the runner would cut short. */
  work: z.number().int().nonnegative(),
  /** The agents among it. */
  agents: z.number().int().nonnegative(),
  /** The runner is updating itself, or waits to: another server would cut that off. */
  updating: z.boolean(),
});
export type RunnerHoldReply = z.infer<typeof RunnerHoldReply>;

/**
 * - `off`: nothing to connect to.
 * - `connecting`: its first try, or one after a drop.
 * - `connected`
 * - `waiting`: the last try failed, with `error`; the next one is at `retryAt`.
 */
export const OutwardState = z.enum(["off", "connecting", "connected", "waiting"]);
export type OutwardState = z.infer<typeof OutwardState>;

export const OutwardStatus = z.object({
  state: OutwardState,
  url: z.string().nullable(),
  /** The id of the credential in use, which tells a new one from the last; never the credential. */
  credential: z.string().nullable(),
  board: PairedBoard.nullable(),
  error: z.string().nullable(),
  retryAt: z.string().nullable(),
  /** Since when it has been connected; null unless it is. */
  since: z.string().nullable(),
});
export type OutwardStatus = z.infer<typeof OutwardStatus>;
