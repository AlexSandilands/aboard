import type { Context } from "hono";
import { isIP } from "node:net";
import type { TrustedProxy } from "../signInConfig.ts";
import { addressKind } from "./addresses.ts";
import { peerAddress } from "./guard.ts";

// The headers a reverse proxy adds for the client it forwards (ADR 0026). Anyone can send them, so they say something
// only where the server was told which proxy stands before it, and only those that proxy is known to set itself.

const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
];

/**
 * Who `tailscale serve` says is at the browser (https://tailscale.com/kb/1312/serve#identity-headers). It sets them for a
 * tailnet user and removes any a client sent, so they are believed behind it and nowhere else.
 */
const TAILSCALE_IDENTITY = ["tailscale-user-login", "tailscale-user-name", "tailscale-user-profile-pic"];

export type Forwarding =
  /** `refused`: what is wrong with the headers, for the server's log. */
  | { refused: string }
  /** `clientAddress`: whom the proxy forwarded, or null where no proxy is trusted and the peer is the client. */
  | { refused: null; clientAddress: string | null };

const refused = (message: string): Forwarding => ({ refused: message });

/**
 * The header in which each proxy names the client. Each sets it anew, whatever the client sent.
 *
 * - Railway: `X-Real-IP` (https://docs.railway.com/networking/public-networking/specs-and-limits). Its
 *   `X-Forwarded-For` is a list a client can start, so it is never read.
 * - Caddy (`reverse_proxy`) and Tailscale (`tailscale serve`): `X-Forwarded-For`, which both replace rather than add to.
 *   A Caddy told to trust a proxy before it sends that proxy's list, which is refused.
 */
const CLIENT_HEADER: Record<NonNullable<TrustedProxy>, "x-real-ip" | "x-forwarded-for"> = {
  railway: "x-real-ip",
  caddy: "x-forwarded-for",
  tailscale: "x-forwarded-for",
};

/**
 * Reads the forwarding headers of a request to a server at `host`.
 *
 * With no proxy trusted a request that has any is refused: nothing that may call sends them. Behind a proxy its own
 * have to be there and right: the client in its header, `X-Forwarded-Proto` https and `X-Forwarded-Host` the Host asked
 * for, so a list, a missing one or another host didn't come from it alone. `Forwarded` none of them sets. `X-Real-IP`
 * is set by Railway only, so behind another it came from the client.
 */
export function readForwarding(c: Context, proxy: TrustedProxy, host: string): Forwarding {
  const header = (name: string) => c.req.header(name);
  if (proxy !== "tailscale") {
    // Only Tailscale sets them, so before anything else they came from the client, naming whoever it liked.
    const named = TAILSCALE_IDENTITY.find((name) => header(name) !== undefined);
    if (named) return refused(`it sent ${named}, and Tailscale isn't the proxy`);
  }
  if (proxy === null) {
    const sent = FORWARDING_HEADERS.find((name) => header(name) !== undefined);
    return sent ? refused(`no proxy is trusted, and it sent ${sent}`) : { refused: null, clientAddress: null };
  }
  const clientHeader = CLIENT_HEADER[proxy];
  const client = header(clientHeader);
  const forwardedHost = header("x-forwarded-host");
  if (client === undefined) return refused(`${clientHeader} is missing`);
  if (isIP(client) === 0) return refused(`${clientHeader} isn't one address`);
  if (header("x-forwarded-proto") !== "https") return refused("x-forwarded-proto isn't https");
  if (forwardedHost !== undefined && forwardedHost.toLowerCase() !== host) {
    return refused(`x-forwarded-host isn't ${host}`);
  }
  const foreign = clientHeader === "x-real-ip" ? ["forwarded"] : ["forwarded", "x-real-ip"];
  const sent = foreign.find((name) => header(name) !== undefined);
  if (sent) return refused(`it sent ${sent}, which this proxy never does`);
  return { refused: null, clientAddress: client };
}

/**
 * The tailnet login `tailscale serve` named for this request, or null when it named nobody: a tagged device, or a
 * request through Funnel. Only behind Tailscale (`proxy`), from this computer, where it connects from, and only once
 * the guard has checked its other headers (`readForwarding`).
 */
export function tailnetLogin(c: Context, proxy: TrustedProxy): string | null {
  if (proxy !== "tailscale") return null;
  const peer = peerAddress(c);
  if (peer === null || addressKind(peer) !== "loopback") return null;
  return c.req.header("tailscale-user-login")?.trim() || null;
}
