import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  ApiErrorBody,
  BRAND,
  FLEET_DESCRIPTOR_PATH,
  FLEET_PAIR_PATH,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_UPDATE_PATH,
  MachineDescriptor,
  MachineSession,
  PairMachineResult,
  boardBasePath,
  machineProtocolCompatible,
  splitBoardPath,
  type PairMachineInput,
  type PairedBoard,
} from "@repo/contracts";
import { addressKind } from "../http/addresses.ts";
import { connectionDevice, type MachineConnections } from "./fleet/connections.ts";
import type { FleetSecrets } from "./fleetSecrets.ts";
import { messageOf as reasonOf } from "./util.ts";

// The board's side of the machine API (docs/features/fleet.md#the-boards-client, ADR 0015): the only code
// that sends a pairing code or a token to another machine, and the rules for when it may.

export type FleetClientErrorReason =
  /** Plain http to somewhere that isn't loopback or the tailnet, or not a URL we can use. */
  | "insecure-address"
  /** Nothing answered, or it timed out. */
  | "unreachable"
  /** Something answered that isn't a runner of ours. */
  | "not-a-runner"
  /** A runner answered, but not the one this token belongs to. Nothing was sent to it. */
  | "wrong-machine"
  /** The runner speaks another protocol version; one side needs updating first. */
  | "protocol-mismatch"
  /** This board holds no token for the runner. */
  | "not-paired"
  /** The runner no longer accepts our token: it was unpaired there. */
  | "revoked"
  /** The runner is paired with another board. */
  | "paired-elsewhere"
  /** The runner refused, with its reason as the message (a wrong pairing code, say). */
  | "rejected";

export class FleetClientError extends Error {
  constructor(
    readonly reason: FleetClientErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "FleetClientError";
  }
}

/** A runner the board knows: who it must be, and one address to reach it at. */
export interface MachineTarget {
  instanceId: string;
  /**
   * `http://100.101.102.103:4318`, an SSH tunnel's `http://127.0.0.1:<port>`, an https URL, or the connection the machine
   * opened itself (`connection://<device id>`).
   */
  url: string;
}

export interface FleetClientDeps {
  secrets: FleetSecrets;
  /** Who this board is to the machine with this instance id, sent when pairing. */
  board: (instanceId: string) => PairedBoard;
  fetch?: typeof fetch;
  /** The connections machines opened to this board; without it there are none. */
  connections?: Pick<MachineConnections, "request">;
  /** Every address a host name resolves to; tests swap in their own. */
  resolve?: (hostname: string) => Promise<string[]>;
  now?: () => Date;
}

export interface FleetClient {
  /**
   * Who answers at `url`: its descriptor, read with no credentials. Throws `not-a-runner` unless it is a runner of
   * ours; the caller decides what a protocol mismatch means for it.
   */
  describe(url: string): Promise<MachineDescriptor>;
  /**
   * Pairs with the runner at `url` using a code its user got from `<id>-server pair`, and stores the token. With
   * `expectedInstanceId` (pairing again with a machine the board knows) any other runner is refused before the
   * code is sent.
   */
  pair(url: string, code: string, expectedInstanceId?: string): Promise<MachineDescriptor>;
  /**
   * A request to a paired runner's machine API with the board's token. The token is sent only once the address has
   * answered, just now, as the runner it belongs to, on a compatible protocol. A 401 throws `revoked`; other
   * statuses are the caller's to read. `anyProtocol` drops the protocol check, for the one request that is how a
   * mismatch ends: the update.
   */
  request(target: MachineTarget, path: string, init?: RequestInit, options?: MachineRequestOptions): Promise<Response>;
  /** What the runner says our token is good for: the check that a pairing still stands. */
  session(target: MachineTarget): Promise<MachineSession>;
  /** Unpairs: tells the runner to drop our token, or the connection it opened, and forgets the token here either way. */
  unpair(target: MachineTarget): Promise<void>;
}

export interface MachineRequestOptions {
  /** Send even to a runner on another protocol version. Only the update request may: its shape never changes. */
  anyProtocol?: boolean;
  /** How long to wait for the answer, for a request the runner holds open or works on for a while. */
  timeoutMs?: number;
}

const TIMEOUT_MS = 10_000;
/** How long an address counts as the runner it last proved to be, before it is asked again. */
const VERIFIED_FOR_MS = 30_000;

async function resolveAll(hostname: string): Promise<string[]> {
  return (await dnsLookup(hostname, { all: true })).map((a) => a.address);
}

const safeForPlainHttp = (address: string) => {
  const kind = addressKind(address);
  return kind === "loopback" || kind === "tailnet";
};

/**
 * The origins to try for `url`, in order, for anything that sends a credential to another computer. https goes
 * anywhere: the certificate vouches for the host and encrypts the path. Plain http goes only to loopback (an SSH tunnel)
 * or the tailnet (WireGuard), by IP address: a name is resolved here and its addresses used, so what was checked is
 * what is connected to. IPv4 first: every server listens on it, and a tailnet name resolves to an IPv6 address too.
 */
export async function safeOrigins(url: string, resolve = resolveAll): Promise<string[]> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new FleetClientError("insecure-address", `"${url}" is not a URL`);
  }
  if (parsed.username || parsed.password) {
    throw new FleetClientError("insecure-address", "The URL can't carry a user name or password");
  }
  if (parsed.protocol === "https:") return [parsed.origin];
  if (parsed.protocol !== "http:") {
    throw new FleetClientError("insecure-address", `The URL must be http or https, not ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  const literal = host.replace(/^\[(.*)\]$/, "$1");
  let addresses: string[];
  if (isIP(literal)) addresses = [literal];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      throw new FleetClientError("unreachable", `Can't find ${host}`);
    }
  }
  if (addresses.length === 0 || !addresses.every(safeForPlainHttp)) {
    throw new FleetClientError(
      "insecure-address",
      `${host} isn't on this machine or the tailnet, so plain http to it could be read on the way. ` +
        "Use its Tailscale address, an SSH tunnel or https.",
    );
  }
  return [...new Set(addresses)]
    .toSorted((a, b) => isIP(a) - isIP(b))
    .map((address) => `http://${isIP(address) === 6 ? `[${address}]` : address}:${parsed.port || "80"}`);
}

/** The board a machine connects to, from what was typed: the server, and the board on it when the address names one. */
export function boardAddress(url: string): string {
  const { origin, pathname } = new URL(url);
  const { board } = splitBoardPath(pathname);
  return board ? `${origin}${boardBasePath(board)}` : origin;
}

/** `safeOrigins` for a board's address, with the board kept in each. */
export async function safeBoardAddresses(
  url: string,
  resolve?: (host: string) => Promise<string[]>,
): Promise<string[]> {
  const origins = await safeOrigins(url, resolve);
  const path = boardAddress(url).slice(new URL(url).origin.length);
  return origins.map((origin) => `${origin}${path}`);
}

/** A descriptor answer. Throws `not-a-runner` unless it is from a runner of ours; `from` says where, in a sentence. */
export async function readDescriptor(res: Response, from: string): Promise<MachineDescriptor> {
  const parsed = res.ok ? MachineDescriptor.safeParse(await res.json().catch(() => null)) : null;
  if (!parsed?.success || parsed.data.id !== BRAND.id || parsed.data.role !== "runner") {
    throw new FleetClientError("not-a-runner", `${from} isn't a ${BRAND.name} runner`);
  }
  return parsed.data;
}

export function createFleetClient(deps: FleetClientDeps): FleetClient {
  const fetchFn = deps.fetch ?? fetch;
  const resolve = deps.resolve ?? resolveAll;
  const now = deps.now ?? (() => new Date());
  /** Origin → the instance id it proved to be, and when. */
  const verified = new Map<string, { instanceId: string; at: number; compatible: boolean }>();

  /** A connection the machine opened is its own address: there is nothing to look up, and nobody else on it. */
  const originsOf = (url: string): Promise<string[]> =>
    connectionDevice(url) === null ? safeOrigins(url, resolve) : Promise.resolve([url]);

  /** One request, never following a redirect: a redirect would carry what we send to an address nobody checked. */
  async function send(
    origin: string,
    path: string,
    init: RequestInit = {},
    timeoutMs: number = TIMEOUT_MS,
  ): Promise<Response> {
    const device = connectionDevice(origin);
    if (device !== null) {
      try {
        if (!deps.connections) throw new Error("This board takes no connections from machines");
        return await deps.connections.request(device, path, init, timeoutMs);
      } catch (error) {
        throw new FleetClientError("unreachable", reasonOf(error));
      }
    }
    let res: Response;
    try {
      res = await fetchFn(`${origin}${path}`, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new FleetClientError("unreachable", `Nothing answers at ${origin}`);
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      throw new FleetClientError("not-a-runner", `${origin} answered with a redirect, which a runner never does`);
    }
    return res;
  }

  async function describeOrigin(origin: string): Promise<MachineDescriptor> {
    verified.delete(origin);
    const res = await send(origin, FLEET_DESCRIPTOR_PATH);
    return readDescriptor(res, origin);
  }

  function requireCompatible(descriptor: MachineDescriptor): void {
    if (machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, descriptor.protocolVersion)) return;
    throw new FleetClientError(
      "protocol-mismatch",
      `${descriptor.name} speaks machine protocol ${descriptor.protocolVersion} (version ${descriptor.version}) and ` +
        `this board ${MACHINE_PROTOCOL_VERSION} (version ${BRAND.version}); update the older one`,
    );
  }

  function requireMachine(descriptor: MachineDescriptor, instanceId: string, origin: string): void {
    if (descriptor.instanceId === instanceId) return;
    throw new FleetClientError(
      "wrong-machine",
      `${origin} is ${descriptor.name}, not the machine expected there; nothing was sent to it`,
    );
  }

  /** The first of `url`'s origins that answers, and who it says it is. */
  async function reach(url: string): Promise<{ origin: string; descriptor: MachineDescriptor }> {
    const origins = await originsOf(url);
    for (const [i, origin] of origins.entries()) {
      try {
        return { origin, descriptor: await describeOrigin(origin) };
      } catch (error) {
        // Only silence moves on to the next address; an answer, right or wrong, is the answer.
        const last = i === origins.length - 1;
        if (last || !(error instanceof FleetClientError) || error.reason !== "unreachable") throw error;
      }
    }
    throw new FleetClientError("unreachable", `Nothing answers at ${url}`);
  }

  /** The origin for `target`, proved (now, or within `VERIFIED_FOR_MS`) to be that runner on our protocol. */
  async function verify(target: MachineTarget, anyProtocol: boolean): Promise<string> {
    const fresh = (origin: string) => {
      const known = verified.get(origin);
      return (
        known?.instanceId === target.instanceId &&
        (known.compatible || anyProtocol) &&
        now().getTime() - known.at < VERIFIED_FOR_MS
      );
    };
    const proved = (await originsOf(target.url)).find(fresh);
    if (proved) return proved;
    const { origin, descriptor } = await reach(target.url);
    requireMachine(descriptor, target.instanceId, origin);
    if (!anyProtocol) requireCompatible(descriptor);
    verified.set(origin, {
      instanceId: target.instanceId,
      at: now().getTime(),
      compatible: machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, descriptor.protocolVersion),
    });
    return origin;
  }

  const messageOf = async (res: Response): Promise<string> => {
    const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
    return body.success ? body.data.error.message : `The machine answered ${res.status}`;
  };

  const client: FleetClient = {
    async describe(url) {
      return (await reach(url)).descriptor;
    },

    async pair(url, code, expectedInstanceId) {
      const { origin, descriptor } = await reach(url);
      if (expectedInstanceId) requireMachine(descriptor, expectedInstanceId, origin);
      requireCompatible(descriptor);
      const input: PairMachineInput = { code, board: deps.board(descriptor.instanceId) };
      const res = await send(origin, FLEET_PAIR_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        throw new FleetClientError(res.status === 409 ? "paired-elsewhere" : "rejected", await messageOf(res));
      }
      const result = PairMachineResult.safeParse(await res.json().catch(() => null));
      // The token belongs to whoever answered the descriptor; an answer naming another machine is not kept.
      if (!result.success || result.data.instanceId !== descriptor.instanceId) {
        throw new FleetClientError("not-a-runner", `${origin} gave an answer to pairing that can't be used`);
      }
      deps.secrets.set(descriptor.instanceId, {
        token: result.data.token,
        tokenId: result.data.tokenId,
        pairedAt: now().toISOString(),
      });
      return { ...descriptor, paired: true };
    },

    async request(target, path, init = {}, options = {}) {
      // As the runner will read it: `/fleet/../api/board` is not a machine path, and a token goes to no other.
      const { pathname, search, host } = new URL(path, "http://machine.invalid");
      // A board's store there has its own address in front (ADR 0038).
      const { path: onBoard } = splitBoardPath(pathname);
      if (host !== "machine.invalid" || !(onBoard.startsWith("/fleet/") || onBoard === FLEET_UPDATE_PATH)) {
        throw new Error(`${path} is not a machine API path`);
      }
      // The machine opened a connection of its own with its credential, so there is no token to send over it.
      const connected = connectionDevice(target.url) !== null;
      const stored = connected ? null : deps.secrets.get(target.instanceId);
      if (!stored && !connected) {
        throw new FleetClientError("not-paired", "This board isn't paired with that machine");
      }
      const origin = await verify(target, options.anyProtocol === true);
      const headers = new Headers(init.headers);
      if (stored) headers.set("authorization", `Bearer ${stored.token}`);
      const res = await send(origin, `${pathname}${search}`, { ...init, headers }, options.timeoutMs).catch(
        (error: unknown) => {
          // Not sent again here, since it may have arrived; but the next call asks afresh who answers where, and so
          // moves on to the name's other addresses.
          verified.delete(origin);
          throw error;
        },
      );
      if (res.status === 401) {
        verified.delete(origin);
        throw new FleetClientError("revoked", "The machine no longer accepts this board; pair it again");
      }
      return res;
    },

    async session(target) {
      const res = await client.request(target, FLEET_SESSION_PATH);
      const parsed = res.ok ? MachineSession.safeParse(await res.json().catch(() => null)) : null;
      if (!parsed?.success) throw new FleetClientError("rejected", await messageOf(res));
      return parsed.data;
    },

    async unpair(target) {
      try {
        if (connectionDevice(target.url) !== null || deps.secrets.get(target.instanceId))
          await client.request(target, FLEET_SESSION_PATH, { method: "DELETE" });
      } catch (error) {
        // Unreachable or already revoked: the token is forgotten here regardless, and `pair revoke` on the machine
        // ends it there.
        if (!(error instanceof FleetClientError)) throw error;
      } finally {
        deps.secrets.remove(target.instanceId);
      }
    },
  };
  return client;
}
