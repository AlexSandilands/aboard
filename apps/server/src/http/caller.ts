import type { Device, Requester } from "@repo/contracts";
import type { Context } from "hono";

// Whose credential a request came with, as Cortex's guard (publicGuard.ts) set it.

export interface Caller {
  /** Null where nobody has to be signed in. */
  device: Device | null;
  address: string | null;
  /** Whether the device can manage Cortex as its row says now; without it, what `device` said as the request came in. */
  managesNow?: () => boolean;
  /** The guard let the request through as one from a device that can manage Cortex (managePaths.ts). */
  asManager?: boolean;
  /** No route has seen the request: it was answered while it waited for its turn (readQueue.ts). */
  leftOut?: boolean;
}

/**
 * The owner as `local` sign-in lets them in: a caller on this computer with no credential (ADR 0041). No device of the
 * list: no row has this id, so nothing can revoke or keep it. A browser to the approval of what it starts, but what the
 * owner alone does at a browser (`ownerAtBrowser`) it does only from a page, as on a board.
 */
export const LOCAL_OWNER: Device = {
  id: "this-computer",
  kind: "browser",
  name: "This computer",
  createdAt: new Date(0).toISOString(),
  lastUsedAt: null,
  expiresAt: null,
  canManage: true,
};

export const isLocalOwner = (device: Device | null): boolean => device?.id === LOCAL_OWNER.id;

/**
 * What Sec-Fetch-Site says of a request a page of this server made, or the owner typed: not another site's (m8), nor
 * `same-site`, a page of another port on this computer (another server's).
 */
const OUR_SITE = new Set(["same-origin", "none"]);

/**
 * Whether a page in a browser sent the request: it sends Origin with every write, and Sec-Fetch-Site with every request.
 * curl and an agent send neither unless they set out to (the guard has checked an Origin is ours). A link or an image
 * on another site sends `cross-site`, and no Origin on a GET: that is no page of this server's.
 */
export const fromPage = (c: Context): boolean =>
  c.req.header("origin") !== undefined || OUR_SITE.has(c.req.header("sec-fetch-site") ?? "");

/**
 * Whether the owner is at a browser: a signed-in browser's device, or with `local` sign-in a page of this server. An
 * agent on this computer is the owner too, but what only the owner at a browser does (managing devices, boards and what
 * a start is made of) is refused to it, as a board refuses it to one (ADR 0041).
 */
export function ownerAtBrowser(c: Context): boolean {
  const device = deviceOf(c);
  return device?.kind === "browser" && (!isLocalOwner(device) || fromPage(c));
}

/**
 * Whether the caller can manage Cortex (ADR 0051): the owner at a browser, on a device that was allowed to. Read
 * from its row each time, so it is as it is now. Beside `ownerAtBrowser`, never in its place: a program is no browser.
 */
export const canManage = (c: Context): boolean =>
  ownerAtBrowser(c) && (callers.get(c)?.managesNow?.() ?? deviceOf(c)!.canManage);

/** By context, not by request: a body limit puts another request in its place (hono/body-limit). */
const callers = new WeakMap<Context, Caller>();

export const setCaller = (c: Context, caller: Caller): void => void callers.set(c, caller);

/** The guard says it let this request through because its device can manage Cortex. */
export function passedAsManager(c: Context): void {
  const caller = callers.get(c);
  if (caller) callers.set(c, { ...caller, asManager: true });
}

/**
 * Whether the permission the guard let this request through on is gone since. A sender can hold its body back for as long
 * as it likes, so whoever reads one asks again once it is here.
 */
export const lostManage = (c: Context): boolean => callers.get(c)?.asManager === true && !canManage(c);

/** Says that no route sees this request. */
export function leaveOut(c: Context): void {
  const caller = callers.get(c);
  if (caller) callers.set(c, { ...caller, leftOut: true });
}

/** Whether the request was answered before any route saw it, so its credential hasn't been used for anything. */
export const wasLeftOut = (c: Context): boolean => callers.get(c)?.leftOut === true;

/** The device whose credential the guard accepted for this request; null for one that needed none. */
export const deviceOf = (c: Context): Device | null => callers.get(c)?.device ?? null;

/** Who asks, for what only the owner at a browser does. */
export const ownerAsking = (c: Context): Requester => {
  const device = deviceOf(c);
  return { kind: "owner", id: device?.id ?? null, name: device?.name ?? null };
};

/** Where the request came from, through the proxy; null where that can't be told. */
export const clientAddressOf = (c: Context): string | null => callers.get(c)?.address ?? null;
