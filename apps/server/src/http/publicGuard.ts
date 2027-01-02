import {
  brandEnv,
  APP_SIGN_IN_PATH,
  CLI_KEY_PATH,
  CLI_SIGN_IN_CODE_PATH,
  CLI_SIGN_IN_PATH,
  CLI_SIGN_IN_TOKEN_PATH,
  COMMANDS_PATH,
  APP_SIGN_IN_TOKEN_PATH,
  FLEET_CONNECT_PATH,
  FLEET_JOIN_PATH,
  GITHUB_APP_CONNECT_PATH,
  INSTALL_FILES,
  PASSKEY_NEW_OPTIONS_PATH,
  SERVER_MOVE_ALLOWED_PATH,
  SERVER_MOVE_ALLOW_PATH,
  SERVER_MOVE_KEY_PATH,
  PASSKEY_NEW_PATH,
  PASSKEY_OPTIONS_PATH,
  PASSKEY_PATH,
  PASSKEY_SCRIPT_PATH,
  SESSION_PATH,
  SIGN_IN_CALLBACK_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
  type Device,
  type Requester,
} from "@repo/contracts";
import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "../config.ts";
import { scrub } from "../logging.ts";
import type { DevicesService } from "../services/access/devices.ts";
import { publicOrigin, type SignInConfig } from "../signInConfig.ts";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import { addressKind } from "./addresses.ts";
import { readSessionCookie } from "./authCookies.ts";
import {
  LOCAL_OWNER,
  canManage,
  deviceOf,
  fromPage,
  isLocalOwner,
  lostManage,
  ownerAtBrowser,
  passedAsManager,
  setCaller,
  wasLeftOut,
} from "./caller.ts";
import { forbidden, peerAddress, unauthorized } from "./guard.ts";
import { cameThroughServe } from "../integrations/signIn/serveSocket.ts";
import { readForwarding } from "./proxy.ts";
import { isConnectPath, resourceMetadataPath, resourceOpens } from "./connectPaths.ts";
import { CANT_MANAGE, needsManage } from "./managePaths.ts";
import { isMoveApiPath } from "./movePaths.ts";
import type { ConnectorAccess } from "../services/access/connectorAccess.ts";

export const SIGNED_OUT_PATH = "/auth/signed-out";

/** The only paths answered without a credential, beside `/api/health`. Whole paths, so nothing is open by its prefix. */
const OPEN_PATHS = new Set([
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  SIGN_IN_CALLBACK_PATH,
  SIGN_OUT_PATH,
  SIGNED_OUT_PATH,
  STAND_IN_PATH,
  // Signing in with a passkey has its challenge in the signing-in cookie; adding one checks for the owner's browser or a
  // setup link's code itself (ADR 0041).
  PASSKEY_PATH,
  PASSKEY_OPTIONS_PATH,
  PASSKEY_SCRIPT_PATH,
  PASSKEY_NEW_PATH,
  PASSKEY_NEW_OPTIONS_PATH,
  // The desktop app's sign-in: the question checks the owner's browser itself, and the app has no credential yet when it
  // trades its code (ADR 0036).
  APP_SIGN_IN_PATH,
  APP_SIGN_IN_TOKEN_PATH,
  // A computer's command line signs in the same way, or with a code its owner types (ADR 0061).
  CLI_SIGN_IN_PATH,
  CLI_SIGN_IN_CODE_PATH,
  CLI_SIGN_IN_TOKEN_PATH,
  // A machine swaps its join code for a credential there (ADR 0031). The route refuses a browser.
  FLEET_JOIN_PATH,
  // Moving the whole server here (ADR 0043): the question checks the owner's browser itself, and the old Cortex has no
  // key yet when it trades its code.
  SERVER_MOVE_ALLOW_PATH,
  SERVER_MOVE_KEY_PATH,
]);

/**
 * What a browser asks for to install the web app, as it does without the page's cookie, and a phone's icon service from
 * outside altogether. Files of the build, the same on every server, so they open to a read only, and only at the
 * server's own address: under a board's, an answer would say that there is such a board.
 */
const INSTALL_PATHS = new Set(INSTALL_FILES);

/** Paths a program calls, which get a 401 to act on. Anything else a browser opens is a page: it goes to sign in. */
const isProgramPath = (path: string) =>
  path !== GITHUB_APP_CONNECT_PATH && /^\/(?:api|mcp|events|fleet|machine|auth|server-moves)(?:\/|$)/.test(path);

/** A file sent ahead of a command, and the one a command gave: beside `COMMANDS_PATH`, and only for whoever ran it. */
const isCommandFilePath = (path: string) =>
  /^\/api\/commands\/(?:files(?:\/[^/]+\/parts\/\d+)?|[^/]+\/file)$/.test(path);

/**
 * What a runner's credential opens: the machine API, asking whose credential it is, and the files of the commands its
 * agents run, which it passes on (http/routes/commands.ts). Never the board.
 */
const isRunnerPath = (path: string) => path.startsWith("/fleet/") || path === SESSION_PATH || isCommandFilePath(path);

/** The machine whose credential came with a call, if one did. */
function runnerOf(c: Context, devices: Pick<DevicesService, "verify">): Device | null {
  const token = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const device = token ? devices.verify(token) : null;
  return device?.kind === "runner" ? device : null;
}

/** What a computer's command line opens (ADR 0061): the commands, whose own rights hold it, but never the yes. */
const isCliPath = (path: string) =>
  path === COMMANDS_PATH ||
  path === SESSION_PATH ||
  path === CLI_KEY_PATH ||
  /^\/api\/commands\/[^/]+$/.test(path) ||
  isCommandFilePath(path);

/**
 * What only the owner's browser changes, beside the devices: what a start is made of. A hand-off's prompt, Sail's
 * settings, a machine's folders and checks or a project's repository decide what an approved task runs, and no approval
 * of a task covers them (docs/features/cortex.md#approval). Reading them is open, and so is what agents are for: tasks,
 * plans, links, reviews, and adding a project.
 */
const OWNERS_WRITES = [
  /^\/api\/(?:settings|sail|suggestions|skill-sync|skill-library|fleet)(?:\/|$)/,
  /^\/api\/projects\/[^/]+(?:\/(?!recurring$).*)?$/,
  // Where every board is copied to, whole, and what is put back of it.
  /^\/api\/backup(?:\/|$)/,
  // The PR row's Merge, which needs no auto-merge flag because it is the owner's own click. An agent merges through
  // merge_task_pr, which holds it to the flag (github-prs.md#merge_task_pr).
  /^\/api\/links\/[^/]+\/merge$/,
];

/** Requests this process makes to itself. Nothing that arrives over the network can be one. */
const internal = new WeakMap<Request, Requester | null>();

/**
 * Lets a request the server makes to its own app past the guard: it has no device. What it changes is put down to
 * `requester`, the server's own without one. Returns it.
 */
export function asInternal(request: Request, requester: Requester | null = null): Request {
  internal.set(request, requester);
  return request;
}

/** Who an internal request is made for, when it names somebody. */
export const internalRequester = (request: Request): Requester | null => internal.get(request) ?? null;

/**
 * Lets only the owner at a signed-in browser through: what manages devices. Every other credential is held by a
 * program, and an agent that reads what others wrote could be talked into adding a device for them.
 */
export const ownerOnly: MiddlewareHandler = ownerOnlyTo("manage devices");

/** `ownerOnly` for something else the owner alone does, as the refusal says it. */
export function ownerOnlyTo(what: string): MiddlewareHandler {
  return async (c, next) =>
    ownerAtBrowser(c) ? next() : forbidden(c, `Only the owner can ${what}, signed in with a browser`);
}

/**
 * The refusal of a request that takes a device that can manage Cortex (ADR 0051), or null when it may go on. Asked after
 * `setCaller`, and beside `OWNERS_WRITES` and `ownerOnly`: what is open here is still refused to a program there.
 */
function refusedToManage(c: Context, path: string, reading: boolean): Response | null {
  const program = !ownerAtBrowser(c);
  if (!needsManage(path, { reading, program })) return null;
  if (canManage(c)) {
    passedAsManager(c);
    return null;
  }
  // The browser comes back here from the new Cortex, another site, so with `local` it doesn't count as a page of ours. The
  // answer's one-time state ties it to a move started here.
  if (reading && path === SERVER_MOVE_ALLOWED_PATH && isLocalOwner(deviceOf(c))) return null;
  // The routes that were always the owner's say so themselves, and count as no use of an agent's credential.
  return forbidden(
    c,
    program ? "Only the owner can do this, signed in with a browser that can manage Cortex" : CANT_MANAGE,
  );
}

/** How often the log repeats one reason for refusing: a stranger can cause any of them at will. */
const REFUSAL_LOG_MS = 60 * 1000;

/**
 * Logs why a request was refused before its credential was looked at. Those are what a wrong setting or an unexpected
 * proxy looks like, when nobody at all gets in and the answer can't say more to whoever asked.
 */
function refusalLog() {
  const lastAt = new Map<string, number>();
  return (check: string, why: string): void => {
    const now = Date.now();
    // By check, so the map stays small whatever the requests hold.
    if (now - (lastAt.get(check) ?? -Infinity) < REFUSAL_LOG_MS) return;
    lastAt.set(check, now);
    console.warn(scrub(`[guard] refused a request: ${why}`));
  };
}

export interface PublicGuardOptions {
  config: Pick<Config, "port"> & Partial<Pick<Config, "bind" | "proxy" | "webPort">>;
  signIn: SignInConfig;
  devices: Pick<DevicesService, "verify" | "keep" | "canManage">;
  /** The connections apps made by signing in, whose keys open the resource they were issued for only (ADR 0035). */
  connections: Pick<ConnectorAccess, "resourceOf">;
}

/**
 * The guard of a cloud server (ADR 0026), in place of the localhost one (guard.ts). Every route is closed unless it is
 * listed here, so one added later is behind it without doing anything:
 *
 * - The peer is this computer, or with `bind` public the host's proxy, whose headers have to be right (proxy.ts). With
 *   `bind` private, a computer on the user's own network.
 * - Host is the server's own address, and Origin, when there is one, is too. A browser's write needs one.
 * - A credential: `Authorization: Bearer`, else the browser's cookie. Never in the URL, which proxies log. With `local`
 *   sign-in a caller on this computer needs none: it is the owner, as on a board of its own (ADR 0041). Another computer
 *   needs a device's, and a browser there is told which sign-in would let it in.
 * - A command line's opens the commands only, where each has its own right (commands/index.ts).
 * - A runner's credential opens the machine API only; devices are the owner's browser's alone (`ownerOnly`), and so is
 *   changing what a start is made of (`OWNERS_WRITES`).
 * - Of the owner's browsers, only one that can manage Cortex reaches what `needsManage` names (managePaths.ts).
 */
export function publicGuard({ config, signIn, devices, connections }: PublicGuardOptions): MiddlewareHandler {
  const logRefusal = refusalLog();
  const local = signIn.provider.kind === "local";
  return async (c, next) => {
    if (internal.has(c.req.raw)) return next();
    const path = c.req.path;
    const { method } = c.req;
    const reading = method === "GET" || method === "HEAD";
    // Before the proxy and Host checks: the host asks for it directly, under a name of its own.
    if (path === "/api/health" && reading) return next();

    const peer = peerAddress(c);
    const loopbackOnly = (config.bind ?? "loopback") === "loopback";
    // A host's proxy reaches the server over the host's private network. A peer from outside it is not the proxy.
    const known = peer === null ? loopbackOnly : addressKind(peer) === "loopback" || !loopbackOnly;
    if (!known || (peer !== null && addressKind(peer) === "public")) {
      logRefusal(
        "peer",
        `it came from ${peer ?? "an unknown address"}, not ${loopbackOnly ? "this computer" : "a private network"}`,
      );
      return forbidden(c, "Forbidden peer");
    }

    const origin = publicOrigin(signIn, config.port);
    const { host } = new URL(origin);
    // With `local`, a machine joins and connects at the address the owner gave Add machine, which may be a proxy in front
    // of this computer for https (Caddy, nginx, `tailscale serve`) with a Host and headers of its own. On these two paths,
    // and those of the files its agents' commands have, what gets in is the code or a machine's credential alone, as on the
    // localhost guard before: never a browser, so a page that names this computer by a name of its own gets nothing from
    // them. Anyone else who asks for such a file goes through the checks below.
    const machine = local && isCommandFilePath(path) ? runnerOf(c, devices) : null;
    if (machine && c.req.header("origin") === undefined) {
      setCaller(c, { device: machine, address: peer });
      return withHeaders(c, next, origin);
    }
    if (local && (path === FLEET_JOIN_PATH || path === FLEET_CONNECT_PATH)) {
      if (c.req.header("origin") !== undefined) return forbidden(c, "Forbidden origin");
      if (path === FLEET_CONNECT_PATH) {
        const device = runnerOf(c, devices);
        if (!device) return unauthorized(c);
        setCaller(c, { device, address: peer });
      } else {
        setCaller(c, { device: null, address: peer });
      }
      return withHeaders(c, next, origin);
    }
    const forwarding = readForwarding(c, config.proxy ?? null, host);
    if (forwarding.refused !== null) {
      logRefusal(`proxy: ${forwarding.refused}`, forwarding.refused);
      return forbidden(c, "Forbidden proxy");
    }
    const bearer = c.req.header("authorization");
    // With `local`, a peer that isn't this computer is one on the user's network (`bind` private, checked above). It
    // reaches the server by whatever name that network gives it, so its Host says nothing: what it may do is what its
    // credential opens. Without one it may only join with a code, and a browser there is told what would let it in;
    // with one, it goes on to the checks every caller has, where a credential that doesn't verify gets no further than
    // the paths open to anyone.
    const otherComputer = local && peer !== null && addressKind(peer) !== "loopback";
    if (otherComputer && bearer === undefined && path !== FLEET_JOIN_PATH) {
      logRefusal("local", `${peer} has no credential, and only this computer gets in without one`);
      return forbidden(c, otherComputerRefusal());
    }
    // On this computer `local` answers the names the localhost guard does (ADR 0003), so `localhost` works as well, and
    // at Vite's port as that guard did: in development the page is Vite's, whose proxy passes on its Host and Origin.
    const hosts = local ? localHosts(config.port, config.webPort) : new Set([host]);
    // On the socket `tailscale serve` reaches (Tailscale sign-in), serve sends `Host: localhost` and the address the
    // browser asked for in X-Forwarded-Host, which it always sets: connecting there is the proof it is serve, so that is
    // the address to check, and it has to be there (integrations/signIn/serveSocket.ts).
    const askedFor = cameThroughServe(c) ? c.req.header("x-forwarded-host") : c.req.header("host");
    if (!otherComputer && !hosts.has(askedFor?.toLowerCase() ?? "")) {
      logRefusal("host", `it asked for another host than ${host}`);
      return forbidden(c, "Forbidden host");
    }
    const from = c.req.header("origin");
    if (from !== undefined && from !== origin && !(local && !otherComputer && hosts.has(originHost(from)))) {
      return forbidden(c, "Forbidden origin");
    }

    const address = forwarding.clientAddress ?? peer;
    // On this computer, with `local`, nobody signs in: a caller without a credential is the owner (ADR 0041). The checks
    // above are the localhost guard's (ADR 0003): this Host, this Origin or none, and no proxy's headers.
    if (local && !otherComputer && bearer === undefined) {
      // An agent here is the owner too, but changes what a start is made of only as a board lets one: from a page.
      if (!reading && !fromPage(c) && OWNERS_WRITES.some((pattern) => pattern.test(path))) {
        return forbidden(
          c,
          "Only the owner changes this, from a page of this server: it decides what tasks are started with",
        );
      }
      setCaller(c, { device: LOCAL_OWNER, address });
      return refusedToManage(c, path, reading) ?? withHeaders(c, next, origin);
    }
    // Every browser sends Origin with a write. Without one it isn't a page of ours, whatever cookie came along.
    if (bearer === undefined && !reading && from === undefined && (await readSessionCookie(c, signIn))) {
      return forbidden(c, "Forbidden origin");
    }
    if (bearer === undefined && reading && INSTALL_PATHS.has(new URL(c.req.url).pathname)) {
      setCaller(c, { device: null, address });
      return withHeaders(c, next, origin);
    }
    // An app connecting by signing in (ADR 0035) has no credential until it is done.
    // The move API takes no device's credential at all: each call has the key of its move, which the route checks.
    if (OPEN_PATHS.has(path) || isConnectPath(path) || isMoveApiPath(path)) {
      setCaller(c, { device: null, address });
      return withHeaders(c, next, origin);
    }

    const token =
      bearer === undefined ? await readSessionCookie(c, signIn) : (/^Bearer (.+)$/i.exec(bearer)?.[1] ?? null);
    const device = token ? devices.verify(token) : null;
    // Each kind only the way it is handed out: a browser's credential in a header was taken out of its cookie.
    const accepted = device && (device.kind === "browser") === (bearer === undefined) ? device : null;
    if (!accepted) {
      if (method === "GET" && !isProgramPath(path) && c.req.header("accept")?.includes("text/html")) {
        // The whole path, with the board in front of it.
        const { pathname, search } = new URL(c.req.url);
        return c.redirect(`${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo: pathname + search }).toString()}`);
      }
      // Where an app the owner adds by its address finds out how to connect (RFC 9728): the whole path, with its board.
      const metadata = resourceMetadataPath(new URL(c.req.url).pathname);
      const invalid = token ? ', error="invalid_token"' : "";
      c.header(
        "www-authenticate",
        metadata && path === "/mcp" ? `Bearer resource_metadata="${origin}${metadata}"${invalid}` : "Bearer",
      );
      return unauthorized(c);
    }
    if (accepted.kind === "connector") {
      // The assistant the owner talks to works over MCP alone, however its credential was made. An app's key opens what
      // it was issued for: that MCP address, and nothing else of the board.
      const resource = connections.resourceOf(accepted.id);
      if (resource !== null && (path !== "/mcp" || !resourceOpens(resource, origin, new URL(c.req.url).pathname))) {
        return forbidden(c, `This app's connection opens ${resource} only`);
      }
      if (path !== "/mcp") return forbidden(c, "This app's credential opens /mcp only");
    }
    if (accepted.kind === "runner" && !isRunnerPath(path)) {
      return forbidden(c, "A machine's credential opens the machine API only");
    }
    if (accepted.kind === "cli" && !isCliPath(path)) {
      return forbidden(c, "This computer's key opens commands only");
    }
    if (accepted.kind !== "browser" && !reading && OWNERS_WRITES.some((pattern) => pattern.test(path))) {
      return forbidden(
        c,
        "Only the owner changes this, signed in with a browser: it decides what tasks are started with",
      );
    }
    setCaller(c, { device: accepted, address, managesNow: () => devices.canManage(accepted.id) });
    const refused = refusedToManage(c, path, reading);
    if (refused) return refused;
    await withHeaders(c, next, origin);
    // An agent's first request, unless the route refused it: some have a check of their own, such as `ownerOnly`. Nor one
    // that no route saw: its credential may have run out while it waited, and would never end if it were kept then. A
    // machine's credential is in use once it has joined, which the Fleet says.
    const agent = accepted.kind === "client" || accepted.kind === "connector";
    if (agent && accepted.expiresAt !== null && c.res.status !== 403 && !wasLeftOut(c)) devices.keep(accepted.id);
  };
}

/** Whether the device the guard let in hasn't been signed out since. */
export function stillSignedIn(c: Context, devices: Pick<DevicesService, "active">): boolean {
  const device = deviceOf(c);
  return device === null || isLocalOwner(device) || devices.active(device.id);
}

/** What the guard would answer now to a request it let in before that one waited; null while it would let it in. */
export function refusedSince(c: Context, devices: Pick<DevicesService, "active">): Response | null {
  if (!stillSignedIn(c, devices)) return unauthorized(c);
  return lostManage(c) ? forbidden(c, CANT_MANAGE) : null;
}

/** What a browser on another computer is told by a server with `local` sign-in: the providers that would let it in. */
const otherComputerRefusal = (): string =>
  "This server lets in its own computer only, and has no sign-in for another. To open it from here, start it " +
  `with ${brandEnv("SIGN_IN")}=passkey, tailscale, oidc or workos. An agent or a machine here needs a credential from it.`;

/**
 * The Host a call on this computer may name a `local` Cortex by: the localhost guard's names, at its port or the Vite dev
 * server's (`pnpm dev`, the sandbox). Only loopback names, so a page elsewhere can't use them (DNS rebinding gives its
 * own name), and only on this computer, whose callers are the owner already: a program here sends whatever it likes.
 */
const localHosts = (port: number, webPort?: number): Set<string> =>
  new Set(
    ["127.0.0.1", "localhost", "[::1]"].flatMap((name) =>
      [port, ...(webPort === undefined ? [] : [webPort])].map((p) => `${name}:${p}`),
    ),
  );

/** An Origin's host and port, or "" for one that isn't plain http (a `local` Cortex has no https). */
function originHost(origin: string): string {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" ? url.host : "";
  } catch {
    return "";
  }
}

/** What a browser should hold the pages of a public site to. After the handler, whose response may not be hono's. */
async function withHeaders(c: Context, next: () => Promise<void>, origin: string): Promise<void> {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("x-frame-options", "SAMEORIGIN");
  // Not `no-referrer`, with which a browser sends `Origin: null` with a form.
  c.header("referrer-policy", "same-origin");
  if (origin.startsWith("https:")) c.header("strict-transport-security", "max-age=31536000");
}
