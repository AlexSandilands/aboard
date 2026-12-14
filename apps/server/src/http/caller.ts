import type { Device } from "@repo/contracts";
import type { Context } from "hono";

// Whose credential a request came with, as the guard that checked it says (guard.ts, publicGuard.ts).

export interface Caller {
  /** Null where nobody has to be signed in. */
  device: Device | null;
  address: string | null;
}

const callers = new WeakMap<Request, Caller>();

export const setCaller = (c: Context, caller: Caller): void => void callers.set(c.req.raw, caller);

/** The device whose credential the guard accepted for this request; null for one that needed none. */
export const deviceOf = (c: Context): Device | null => callers.get(c.req.raw)?.device ?? null;

/** Where the request came from, through the proxy; null where that can't be told. */
export const clientAddressOf = (c: Context): string | null => callers.get(c.req.raw)?.address ?? null;
