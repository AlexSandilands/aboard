import { AsyncLocalStorage } from "node:async_hooks";
import { cancelledCallOf, toolCallOf } from "../../http/toolCall.ts";
import { ASK_WITHIN_MS, CortexUnreachableError, type CortexLink } from "./cortexLink.ts";

// How an agent's call waits out a short outage of Cortex, such as its restart (ADR 0042,
// docs/features/fleet.md#a-short-outage): one that wasn't sent is held until the connection is back (`ready` in
// outward.ts) and sent then; one that was sent is never sent again, unless a second time changes nothing.

/**
 * How long after an agent made its call the answer is still waited for. Codex and Claude Code give up on a call after 60
 * seconds; an agent told before that its answer was lost knows to look before it repeats it.
 */
const ANSWER_WITHIN_MS = 55_000;
/** What an ask gets at the least, however long the call was held. */
const MIN_ASK_MS = 10_000;

interface AgentCall {
  startedAt: number;
  /** Aborted once the agent no longer waits for the answer. */
  signal: AbortSignal;
}

const current = new AsyncLocalStorage<AgentCall>();
/** The calls being answered, by who made them, for the notification that cancels one. */
const underWay = new Map<string, Set<AbortController>>();

/**
 * Who a request is from, as far as a server without sessions can tell, with the call's id. Two agents of one CLI may use
 * the same id at once, and then neither is taken for the other.
 */
const callKey = (request: Request, id: unknown): string =>
  JSON.stringify([
    new URL(request.url).pathname,
    request.headers.get("user-agent"),
    request.headers.get("authorization"),
    id,
  ]);

/**
 * Answers an agent's POST with `answer`, during which `askHeld` knows when the call was made and whether the agent
 * still waits: until it hangs up, or cancels the call as MCP clients do, with a notification in a request of its own.
 */
export async function asAgentCall<T>(request: Request, answer: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const call = await toolCallOf(request);
  if (!call || call === "batch") {
    const cancelled = call ? null : await cancelledCallOf(request);
    if (cancelled !== null) {
      const calls = underWay.get(callKey(request, cancelled));
      if (calls?.size === 1) for (const one of calls) one.abort();
    }
    return answer();
  }
  const cancel = new AbortController();
  const key = callKey(request, call.id);
  const calls = underWay.get(key) ?? new Set();
  underWay.set(key, calls.add(cancel));
  try {
    return await current.run({ startedAt, signal: AbortSignal.any([request.signal, cancel.signal]) }, answer);
  } finally {
    calls.delete(cancel);
    if (calls.size === 0) underWay.delete(key);
  }
}

/** Holds the call being answered until Cortex can be asked, or it isn't worth waiting for any longer (`CortexLink.ready`). */
export function untilReady(link: Pick<CortexLink, "ready">): Promise<boolean> {
  const { startedAt, signal } = current.getStore() ?? { startedAt: Date.now(), signal: undefined };
  // Outside the call: the connection it has the runner open is everybody's, and lasts longer.
  return current.exit(() => link.ready(startedAt, signal));
}

/**
 * Asks Cortex for an agent, holding the ask while Cortex is away for a short time. `repeat`: asking twice changes nothing
 * more than asking once, so an ask whose answer was lost is made once more. Rejects as `CortexLink.ask` does.
 */
export async function askHeld(
  link: Pick<CortexLink, "ask" | "ready">,
  method: string,
  params: unknown,
  { timeoutMs = ASK_WITHIN_MS, repeat = false }: { timeoutMs?: number; repeat?: boolean } = {},
): Promise<unknown> {
  const { startedAt, signal } = current.getStore() ?? { startedAt: Date.now(), signal: undefined };
  let lost: CortexUnreachableError | null = null;
  for (;;) {
    const ready = await untilReady(link);
    if (lost && !ready) throw lost;
    if (signal?.aborted) throw new CortexUnreachableError("the agent stopped waiting for the call before it was sent");
    // One that may take minutes on Cortex keeps its time: the user has given such calls longer in the agent's settings.
    const within =
      timeoutMs > ASK_WITHIN_MS
        ? timeoutMs
        : Math.min(timeoutMs, Math.max(MIN_ASK_MS, startedAt + ANSWER_WITHIN_MS - Date.now()));
    try {
      // While it isn't ready, this is the refusal saying why.
      return await link.ask(method, params, within);
    } catch (error) {
      if (!(error instanceof CortexUnreachableError)) throw error;
      if (lost || !ready) throw lost ?? error;
      if (!error.sent) continue;
      if (!repeat) throw error;
      lost = error;
    }
  }
}
