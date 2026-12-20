import {
  ApiErrorBody,
  BRAND,
  FLEET_DESCRIPTOR_PATH,
  MACHINE_PROTOCOL_VERSION,
  FLEET_SESSION_PATH,
  FLEET_UPDATE_PATH,
  MachineDescriptor,
  MachineSession,
  machineProtocolCompatible,
  splitBoardPath,
} from "@repo/contracts";
import { connectionDevice, NotSentError, type MachineConnections } from "./connections.ts";
import { messageOf as reasonOf } from "../../integrations/util.ts";
import { FleetClientError } from "../shared/addresses.ts";

// The board's side of the machine API (docs/features/fleet.md#the-boards-client, ADR 0015): its requests to a machine,
// over the connection the machine opened (ADR 0027), which is the credential.

/** A runner the board knows: who it must be, and one address to reach it at. */
export interface MachineTarget {
  instanceId: string;
  /** The connection the machine opened (`connection://<device id>`). */
  url: string;
}

export interface FleetClientDeps {
  /** The connections machines opened to this board. */
  connections: Pick<MachineConnections, "request">;
  now?: () => Date;
}

export interface FleetClient {
  /** Who answers over `url`, a connection: its descriptor. Throws `not-a-runner` unless it is a runner of ours. */
  describe(url: string): Promise<MachineDescriptor>;
  /**
   * A request to a runner's machine API over its connection, once it has answered, just now, as the runner expected
   * there, on a compatible protocol. A 401 throws `revoked`; other statuses are the caller's to read. `anyProtocol` drops
   * the protocol check, for the one request that is how a mismatch ends: the update.
   */
  request(target: MachineTarget, path: string, init?: RequestInit, options?: MachineRequestOptions): Promise<Response>;
  /** What the runner says the connection is for: the check that it still works for this board. */
  session(target: MachineTarget): Promise<MachineSession>;
  /** Tells the runner to drop the connection it opened, and connect to this board no more. */
  unpair(target: MachineTarget): Promise<void>;
}

export interface MachineRequestOptions {
  /** Send even to a runner on another protocol version. Only the update request may: its shape never changes. */
  anyProtocol?: boolean;
  /** How long to wait for the answer, for a request the runner holds open or works on for a while. */
  timeoutMs?: number;
  /**
   * Asked after the machine is checked and right before the request is written (connections.ts): a throw sends nothing
   * and is thrown as it was.
   */
  beforeWrite?: () => void;
}

const TIMEOUT_MS = 10_000;
/** How long an address counts as the runner it last proved to be, before it is asked again. */
const VERIFIED_FOR_MS = 30_000;

/** A descriptor answer. Throws `not-a-runner` unless it is from a runner of ours; `from` says where, in a sentence. */
export async function readDescriptor(res: Response, from: string): Promise<MachineDescriptor> {
  const parsed = res.ok ? MachineDescriptor.safeParse(await res.json().catch(() => null)) : null;
  if (!parsed?.success || parsed.data.id !== BRAND.id || parsed.data.role !== "runner") {
    throw new FleetClientError("not-a-runner", `${from} isn't a ${BRAND.name} runner`);
  }
  return parsed.data;
}

export function createFleetClient(deps: FleetClientDeps): FleetClient {
  const now = deps.now ?? (() => new Date());
  /** Address → the instance id it proved to be, and when. */
  const verified = new Map<string, { instanceId: string; at: number; compatible: boolean }>();

  async function send(
    origin: string,
    path: string,
    init: RequestInit = {},
    timeoutMs: number = TIMEOUT_MS,
    beforeWrite?: () => void,
  ): Promise<Response> {
    const device = connectionDevice(origin);
    try {
      if (device === null) throw new Error(`${origin} isn't a machine's connection`);
      return await deps.connections.request(device, path, init, timeoutMs, beforeWrite);
    } catch (error) {
      // The caller's own refusal, not the machine's: nothing was sent.
      if (error instanceof NotSentError) throw error.cause;
      throw new FleetClientError("unreachable", reasonOf(error));
    }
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

  /** Who answers over `url`. */
  async function reach(url: string): Promise<{ origin: string; descriptor: MachineDescriptor }> {
    return { origin: url, descriptor: await describeOrigin(url) };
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
    if (fresh(target.url)) return target.url;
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

    async request(target, path, init = {}, options = {}) {
      // As the runner will read it: `/fleet/../api/board` is not a machine path, and a token goes to no other.
      const { pathname, search, host } = new URL(path, "http://machine.invalid");
      // A board's store there has its own address in front (ADR 0038).
      const { path: onBoard } = splitBoardPath(pathname);
      if (host !== "machine.invalid" || !(onBoard.startsWith("/fleet/") || onBoard === FLEET_UPDATE_PATH)) {
        throw new Error(`${path} is not a machine API path`);
      }
      const origin = await verify(target, options.anyProtocol === true);
      const res = await send(origin, `${pathname}${search}`, init, options.timeoutMs, options.beforeWrite).catch(
        (error: unknown) => {
          // Not sent again here, since it may have arrived; but the next call asks afresh who answers.
          if (error instanceof FleetClientError) verified.delete(origin);
          throw error;
        },
      );
      if (res.status === 401) {
        verified.delete(origin);
        throw new FleetClientError("revoked", "The machine no longer works for this board");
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
        await client.request(target, FLEET_SESSION_PATH, { method: "DELETE" });
      } catch (error) {
        // Unreachable, or already gone: revoking its credential ends it anyway.
        if (!(error instanceof FleetClientError)) throw error;
      }
    },
  };
  return client;
}
