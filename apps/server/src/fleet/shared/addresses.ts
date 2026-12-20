import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { boardBasePath, splitBoardPath } from "@repo/contracts";
import { addressKind } from "../../http/addresses.ts";

// Which addresses of a board or machine a credential may be sent to (docs/features/fleet.md#the-boards-client): both
// ends use them, the board to reach a machine and a machine to join and connect to its board.

export type FleetClientErrorReason =
  /** Plain http to somewhere that isn't loopback or the tailnet, or not a URL we can use. */
  | "insecure-address"
  /** Nothing answered, or it timed out. */
  | "unreachable"
  /** Something answered that isn't a runner of ours. */
  | "not-a-runner"
  /** A runner answered, but not the one expected there. Nothing was sent to it. */
  | "wrong-machine"
  /** The runner speaks another protocol version; one side needs updating first. */
  | "protocol-mismatch"
  /** The runner no longer works for this board: it was disconnected there. */
  | "revoked"
  /** The runner refused, with its reason as the message. */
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

async function resolveAll(hostname: string): Promise<string[]> {
  return (await dnsLookup(hostname, { all: true })).map((a) => a.address);
}

const safeForPlainHttp = (address: string) => {
  const kind = addressKind(address);
  return kind === "loopback" || kind === "tailnet";
};

/**
 * The origins to try for `url`, in order, for anything that sends a credential to another computer. https goes
 * anywhere: the certificate vouches for the host and encrypts the path. Plain http goes only to loopback (this computer)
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
