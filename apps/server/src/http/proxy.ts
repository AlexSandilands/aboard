import type { Context } from "hono";
import { isIP } from "node:net";
import type { TrustedProxy } from "../signInConfig.ts";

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

export type Forwarding =
  /** `refused`: what is wrong with the headers, for the server's log. */
  | { refused: string }
  /** `clientAddress`: whom the proxy forwarded, or null where no proxy is trusted and the peer is the client. */
  | { refused: null; clientAddress: string | null };

const refused = (message: string): Forwarding => ({ refused: message });

/**
 * Reads the forwarding headers of a request to a server at `host`.
 *
 * With no proxy trusted a request that has any is refused: nothing that may call sends them. Behind Railway's, its own
 * have to be there and right. It sets `X-Real-IP` to the client, `X-Forwarded-Proto` to https and `X-Forwarded-Host`
 * to the Host asked for (https://docs.railway.com/networking/public-networking/specs-and-limits), so a list, a missing
 * one or another host didn't come from it alone. `Forwarded` it never sets. `X-Forwarded-For`, which a client can start
 * the list of, is never read.
 */
export function readForwarding(c: Context, proxy: TrustedProxy, host: string): Forwarding {
  const header = (name: string) => c.req.header(name);
  if (proxy === null) {
    const sent = FORWARDING_HEADERS.find((name) => header(name) !== undefined);
    return sent ? refused(`no proxy is trusted, and it sent ${sent}`) : { refused: null, clientAddress: null };
  }
  const client = header("x-real-ip");
  const forwardedHost = header("x-forwarded-host");
  if (client === undefined) return refused("x-real-ip is missing");
  if (isIP(client) === 0) return refused("x-real-ip isn't one address");
  if (header("x-forwarded-proto") !== "https") return refused("x-forwarded-proto isn't https");
  if (forwardedHost !== undefined && forwardedHost.toLowerCase() !== host) {
    return refused(`x-forwarded-host isn't ${host}`);
  }
  if (header("forwarded") !== undefined) return refused("it sent forwarded, which this proxy never does");
  return { refused: null, clientAddress: client };
}
