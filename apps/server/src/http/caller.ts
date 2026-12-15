import type { Device } from "@repo/contracts";
import type { Context } from "hono";

// Whose credential a request came with, as the guard that checked it says (guard.ts, publicGuard.ts).

export interface Caller {
  /** Null where nobody has to be signed in. */
  device: Device | null;
  address: string | null;
}

/**
 * The owner as `local` sign-in lets them in: a caller on this computer with no credential (ADR 0041). A browser to every
 * check of who is the owner, and no device of the list: no row has this id, so nothing can revoke or keep it.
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

/** By context, not by request: a body limit puts another request in its place (hono/body-limit). */
const callers = new WeakMap<Context, Caller>();

export const setCaller = (c: Context, caller: Caller): void => void callers.set(c, caller);

/** The device whose credential the guard accepted for this request; null for one that needed none. */
export const deviceOf = (c: Context): Device | null => callers.get(c)?.device ?? null;

/** Where the request came from, through the proxy; null where that can't be told. */
export const clientAddressOf = (c: Context): string | null => callers.get(c)?.address ?? null;
