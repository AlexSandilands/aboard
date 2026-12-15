import type { Device } from "@repo/contracts";
import type { Context } from "hono";

// Whose credential a request came with, as the guard that checked it says (guard.ts, publicGuard.ts).

export interface Caller {
  /** Null where nobody has to be signed in. */
  device: Device | null;
  address: string | null;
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
};

export const isLocalOwner = (device: Device | null): boolean => device?.id === LOCAL_OWNER.id;

/**
 * Whether a page in a browser sent the request: it sends Origin with every write, and Sec-Fetch-Site with every request.
 * curl and an agent send neither unless they set out to (the guard has checked an Origin is ours).
 */
export const fromPage = (c: Context): boolean =>
  c.req.header("origin") !== undefined || c.req.header("sec-fetch-site") !== undefined;

/**
 * Whether the owner is at a browser: a signed-in browser's device, or with `local` sign-in a page of this server. An
 * agent on this computer is the owner too, but what only the owner at a browser does (managing devices, boards and what
 * a start is made of) is refused to it, as a board refuses it to one (ADR 0041).
 */
export function ownerAtBrowser(c: Context): boolean {
  const device = deviceOf(c);
  return device?.kind === "browser" && (!isLocalOwner(device) || fromPage(c));
}

/** By context, not by request: a body limit puts another request in its place (hono/body-limit). */
const callers = new WeakMap<Context, Caller>();

export const setCaller = (c: Context, caller: Caller): void => void callers.set(c, caller);

/** The device whose credential the guard accepted for this request; null for one that needed none. */
export const deviceOf = (c: Context): Device | null => callers.get(c)?.device ?? null;

/** Where the request came from, through the proxy; null where that can't be told. */
export const clientAddressOf = (c: Context): string | null => callers.get(c)?.address ?? null;
