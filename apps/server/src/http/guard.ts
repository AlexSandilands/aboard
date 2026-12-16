import { FLEET_CONNECT_PATH, FLEET_DESCRIPTOR_PATH, FLEET_JOIN_PATH, type Device } from "@repo/contracts";
import type { Context, MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import type { Config } from "../config.ts";
import type { MachinePairing } from "../integrations/fleet/outward.ts";
import { addressKind } from "./addresses.ts";
import { setCaller } from "./caller.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function hostname(hostHeader: string): string {
  return hostHeader.replace(/:\d+$/, "").toLowerCase();
}

/** True for a localhost origin served by this server or the Vite dev server. */
function isAllowedOrigin(origin: string, config: Pick<Config, "port" | "webPort">): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host) && !LOCAL_HOSTS.has(`[${host}]`)) return false;
  const originPort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return originPort === config.port || originPort === config.webPort;
}

export const forbidden = (c: Context, message: string) => c.json({ error: { code: "VALIDATION", message } }, 403);
export const unauthorized = (c: Context) => c.json({ error: { code: "VALIDATION", message: "Unauthorized" } }, 401);

/** The address of the socket a request came in on, or null where there is none (`app.request` in tests). */
export function peerAddress(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? null;
}

/** `/machine/` is where the machine API was before protocol 2, and where its three paths that never move still are. */
const isFleetPath = (path: string) => path.startsWith("/fleet/") || path.startsWith("/machine/");

/** The machine API's two routes that take no token: who the runner is, and trading a pairing code for a token. */
const isPublicFleetPath = (path: string) => path === FLEET_DESCRIPTOR_PATH;

/**
 * A Host a runner's machine API answers to: an IP address, a local name or a Tailscale name. A board reaches a
 * runner by address, so its Host isn't a local name, but DNS rebinding needs a name of the attacker's own.
 */
function isFleetHost(hostHeader: string): boolean {
  const host = hostname(hostHeader);
  return LOCAL_HOSTS.has(host) || isIP(host.replace(/^\[(.*)\]$/, "$1")) !== 0 || host.endsWith(".ts.net");
}

/** Headers a reverse proxy adds for the client it forwards; nothing calling a server on its own machine sends them. */
const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"];

const pairings = new WeakMap<Request, MachinePairing>();

/**
 * Lets a request the board sent over the connection this runner opened to it past the guard, as that board. Nothing that
 * arrives at the listener can be one. Returns it.
 */
export function asConnected(request: Request, pairing: MachinePairing): Request {
  pairings.set(request, pairing);
  return request;
}

/** The board this machine API request came from, over the connection the runner opened to it. */
export function machinePairingOf(c: Context): MachinePairing {
  const pairing = pairings.get(c.req.raw);
  if (!pairing) throw new Error(`${c.req.path} was not authenticated by the guard`);
  return pairing;
}

export interface GuardOptions {
  config: Pick<Config, "token" | "port" | "webPort"> & Partial<Pick<Config, "role" | "bind">>;
  /** The device a credential belongs to (services.devices.verify): how a machine connects to a board. */
  verifyDevice: (token: string) => Device | null;
}

const bearerOf = (c: Context): string | null => /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? null;

/**
 * The guard every request passes (ADRs 0003 and 0015), except on a cloud server, which has its own (publicGuard.ts).
 *
 * Everything but a runner's machine API is local only: it rejects non-local Host headers (DNS rebinding), browser
 * requests from any origin other than this server or the Vite dev server, and any peer that isn't this machine,
 * whether it connected itself or a proxy forwarded it; a Host header alone proves nothing there. It enforces the
 * optional bearer token on /api, /mcp and /events. `/mcp/run` (run tools, and its hook) is not behind the board's token: a run's own token is
 * the credential, so an agent reading untrusted text never holds the board's.
 *
 * A runner's machine API (`/fleet/*`, and the few `/machine/*` paths) is what its board calls, over the connection the
 * runner opened to it (ADR 0027). Those calls never reach the listener; there, everything but the descriptor is refused,
 * and it never answers a browser.
 *
 * A board has two paths for other computers, and neither answers a browser: where a machine connects to it (ADR 0027),
 * which needs the machine's credential, from loopback too, and where a machine swaps a join code for one (ADR 0031).
 */
export function guard({ config, verifyDevice }: GuardOptions): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const host = c.req.header("host");
    const origin = c.req.header("origin");

    if (config.role === "runner" && isFleetPath(path)) {
      if (pairings.has(c.req.raw)) return next();
      if (origin !== undefined) return forbidden(c, "Forbidden origin");
      if (host && !isFleetHost(host)) return forbidden(c, "Forbidden host");
      // Everything else comes over the connection the runner opened (asConnected), never to its listener.
      if (!isPublicFleetPath(path)) return unauthorized(c);
      return next();
    }

    const peer = peerAddress(c);
    if (config.role !== "runner" && path === FLEET_CONNECT_PATH) {
      // Any Host and any peer the listener takes: what gets in here is the credential alone, which no browser holds.
      if (origin !== undefined) return forbidden(c, "Forbidden origin");
      const token = bearerOf(c);
      const device = token ? verifyDevice(token) : null;
      if (!device) return unauthorized(c);
      setCaller(c, { device, address: peer });
      return next();
    }

    if (config.role !== "runner" && path === FLEET_JOIN_PATH) {
      // The code is what gets in, and the route checks it. It limits wrong ones by the address they come from.
      if (origin !== undefined) return forbidden(c, "Forbidden origin");
      setCaller(c, { device: null, address: peer });
      return next();
    }

    // Bound to loopback, the kernel only delivers local peers. Bound wider, a peer we can't see is not let in.
    const local = peer === null ? (config.bind ?? "loopback") === "loopback" : addressKind(peer) === "loopback";
    if (!local) return forbidden(c, "Forbidden peer");
    // A proxy on this machine (for https) makes every one of its clients a loopback peer, whatever the server listens on.
    // Only the machine API, or on a board the paths machines join and connect at, is for them, so a request it forwarded to
    // anything else is refused, as its sender would have been.
    if (PROXY_HEADERS.some((name) => c.req.header(name) !== undefined)) return forbidden(c, "Forbidden peer");
    if (host && !LOCAL_HOSTS.has(hostname(host))) return forbidden(c, "Forbidden host");
    if (origin && !isAllowedOrigin(origin, config)) return forbidden(c, "Forbidden origin");
    if (config.token && (path.startsWith("/api/") || path === "/mcp" || path === "/events") && path !== "/api/health") {
      const auth = c.req.header("authorization");
      const queryToken = c.req.query("token");
      if (auth !== `Bearer ${config.token}` && queryToken !== config.token) return unauthorized(c);
    }
    return next();
  };
}
