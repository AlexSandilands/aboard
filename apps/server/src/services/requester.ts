import { AsyncLocalStorage } from "node:async_hooks";
import type { Device, Requester } from "@repo/contracts";

// Who a change is made for (docs/features/cortex.md#approval): the credential a request came with, or the server's own
// work. Kept beside the call rather than passed through every service, where one forgotten argument would let a
// change pass as the owner's. Code that runs for nobody in particular has none.

interface Context {
  requester: Requester;
  /** False once its request was answered, or its work done. */
  live: boolean;
}

const storage = new AsyncLocalStorage<Context>();

/** Who the running code acts for; null when nobody asked for it. */
export function currentRequester(): Requester | null {
  const context = storage.getStore();
  if (!context) return null;
  // Work a request left behind (a timer, a poll it woke) carries its context on. It is not the owner at the board.
  if (context.requester.kind === "owner" && !context.live) return null;
  return context.requester;
}

/** Whether the running code answers a request of the owner, signed in with a browser. */
export const isOwner = (): boolean => currentRequester()?.kind === "owner";

/**
 * Whether what the running code makes or changes counts as the owner's own for the approval gate: theirs, or an agent's
 * on this computer through its runner, on a Cortex with `local` sign-in (ADR 0046), which is the owner there when it
 * calls Cortex itself. Nothing else the owner alone does: that stays `isOwner`.
 */
export const actsAsOwner = (): boolean => {
  const requester = currentRequester();
  return requester?.kind === "owner" || (requester?.kind === "runner" && requester.trust?.level === "self");
};

/**
 * Runs `fn` for `requester`, whoever the code calling it acts for. What it leaves running once it is done (its promise
 * settled, if it made one) no longer counts as the owner's.
 */
export function asRequester<T>(requester: Requester, fn: () => T): T {
  const context: Context = { requester, live: true };
  const end = () => {
    context.live = false;
  };
  let result: T;
  try {
    result = storage.run(context, fn);
  } catch (error) {
    end();
    throw error;
  }
  // Beside the caller, who gets the promise itself: waiting for a wrapped one would come back some ticks later.
  if (result instanceof Promise) void result.then(end, end);
  else end();
  return result;
}

const KINDS = { browser: "owner", client: "client", connector: "connector", runner: "runner" } as const;

/** A request without a credential is the server's own (a tool it runs for a machine). */
export const requesterOf = (device: Device | null): Requester =>
  device ? { kind: KINDS[device.kind], id: device.id, name: device.name } : { kind: "board", id: null, name: null };

/**
 * The name of the machine the running code acts for when the owner made it Trusted (ADR 0046), whose agents' tasks the
 * owner alone moves to Planned; null for anyone else.
 */
export const trustedMachine = (): string | null => {
  const requester = currentRequester();
  return requester?.kind === "runner" && requester.trust?.level === "trusted"
    ? (requester.name ?? "This machine")
    : null;
};
