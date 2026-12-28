import { AsyncLocalStorage } from "node:async_hooks";
import { cancelledCallOf, toolCallOf } from "../../http/toolCall.ts";
import { ASK_WITHIN_MS, CallNotSentError, CortexUnreachableError, TOO_LATE, type CortexLink } from "./cortexLink.ts";

// How an agent's call waits out a short outage of Cortex, such as its restart (ADR 0042,
// docs/features/fleet.md#a-short-outage): one that wasn't sent is held until the connection is back (`ready` in
// outward.ts) and sent then; one that was sent is never sent again, unless a second time changes nothing.

/** What an agent is told when its time is over and the call may have changed something. */
const MAY_HAVE_CHANGED =
  "This call was sent, but it took too long to answer, so it may have been made. Read what it changes again before you " +
  "repeat it, so nothing is made twice.";

/** What an agent's call is held to from when it arrives (`Outward.callTerms`). */
export interface CallTerms {
  /** Which Cortex this machine was connected to then (`CortexLink.connection`): the call is for that one alone. */
  connection: number;
  /**
   * How long after the call the agent has its answer, or is told there is none, whatever the call does here, on Cortex
   * or at a git host. Codex and Claude Code give up
   * on a call after 60 seconds; an agent told before that its answer was lost knows to look before it repeats it.
   */
  answerMs: number;
  /** The least time an ask is given. With less left, the call is refused instead of sent. */
  leastAskMs: number;
}

interface AgentCall {
  terms: CallTerms;
  startedAt: number;
  /** Aborted once the agent no longer waits for the answer, or was told there is none in time. */
  signal: AbortSignal;
  /** Something that may change what it reaches went out: from then on, no answer doesn't mean nothing was done. */
  mayHaveChanged: boolean;
}

/** An ask ends this long before the call does, so that the agent is told what became of it. */
const ASK_ENDS_EARLIER_MS = 500;

const current = new AsyncLocalStorage<AgentCall>();
/** The calls being answered, by who made them, for the notification that cancels one. */
const underWay = new Map<string, Set<AbortController>>();

/** The calls that were held and whose own request (`inTurn`) hasn't gone out, each with the timer that ends its place. */
const queue = new Map<AgentCall, NodeJS.Timeout>();
/** What each call that waits for its turn does when the queue changed. */
const waiting = new Set<() => void>();
/** The order calls came in, which the queue's own isn't: a call can be held late, by a second outage. */
const arrival = new WeakMap<AgentCall, number>();
let arrivals = 0;

const lastSendAt = ({ startedAt, terms }: AgentCall): number => startedAt + terms.answerMs - terms.leastAskMs;

function leaveQueue(call: AgentCall): void {
  clearTimeout(queue.get(call));
  queue.delete(call);
  for (const look of waiting) look();
}

function joinQueue(call: AgentCall): void {
  if (queue.has(call)) return;
  // One that can't be sent any more, however long what it still waits for takes, holds up nobody.
  queue.set(call, setTimeout(() => leaveQueue(call), lastSendAt(call) - Date.now() + 10).unref());
}

/** Whether a call that came before `call` is still to go out. */
const isBehind = (call: AgentCall): boolean =>
  [...queue.keys()].some((other) => arrival.get(other)! < arrival.get(call)!);

/** Throws when `call` may no longer be sent to `link`. */
function assertSendable(link: Pick<CortexLink, "connection">, call: AgentCall): void {
  if (call.signal.aborted) throw new CallNotSentError("The agent stopped waiting for this call, so it wasn't sent.");
  if (link.connection() !== call.terms.connection) {
    throw new CallNotSentError(
      "This machine was connected to another board, or to none, while this call waited, so it wasn't sent and nothing " +
        "is queued. Look at which board you reach now (board_overview) before you make it again.",
    );
  }
  assertInTime(call);
}

function assertInTime(call: AgentCall): void {
  if (Date.now() > lastSendAt(call)) throw new CallNotSentError(TOO_LATE);
}

/** Aborts when the agent's call being answered is over, for the work it does on this machine. */
export const callSignal = (): AbortSignal | undefined => current.getStore()?.signal;

/**
 * Said right before an agent's call changes something anywhere but on Cortex (a CI rerun at the git host). Throws when
 * the agent no longer waits for it, or too little time is left to tell it how that went.
 */
export function aboutToChange(): void {
  const call = current.getStore();
  if (!call) return;
  if (call.signal.aborted) throw new CallNotSentError(TOO_LATE);
  assertInTime(call);
  call.mayHaveChanged = true;
}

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
 * Answers an agent's POST with `answer`, during which `askHeld` knows when the call was made, for which Cortex, and
 * whether the agent still waits: until it hangs up, or cancels the call as MCP clients do, with a notification in a
 * request of its own. Whatever `answer` is still at when the call's time is over (`CallTerms.answerMs`), the agent gets
 * `refuse`'s answer then, and nothing more is sent for it. `terms` are null on a machine that never connects to a Cortex.
 */
export async function asAgentCall<T>(
  request: Request,
  terms: CallTerms | null,
  answer: () => Promise<T>,
  refuse: (id: unknown, text: string) => T,
): Promise<T> {
  const startedAt = Date.now();
  const place = ++arrivals;
  const call = await toolCallOf(request);
  if (!call || call === "batch") {
    const cancelled = call ? null : await cancelledCallOf(request);
    if (cancelled !== null) {
      const calls = underWay.get(callKey(request, cancelled));
      if (calls?.size === 1) for (const one of calls) one.abort();
    }
    return answer();
  }
  if (!terms) return answer();
  const cancel = new AbortController();
  const key = callKey(request, call.id);
  const calls = underWay.get(key) ?? new Set();
  underWay.set(key, calls.add(cancel));
  const over = new AbortController();
  const mine: AgentCall = {
    terms,
    startedAt,
    signal: AbortSignal.any([request.signal, cancel.signal, over.signal]),
    mayHaveChanged: false,
  };
  arrival.set(mine, place);
  const leave = () => leaveQueue(mine);
  mine.signal.addEventListener("abort", leave, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(
      () => {
        over.abort();
        resolve(refuse(call.id, `UNAVAILABLE: ${mine.mayHaveChanged ? MAY_HAVE_CHANGED : TOO_LATE}`));
      },
      startedAt + terms.answerMs - Date.now(),
    ).unref();
  });
  try {
    return await Promise.race([current.run(mine, answer), late]);
  } finally {
    clearTimeout(timer);
    mine.signal.removeEventListener("abort", leave);
    leave();
    calls.delete(cancel);
    if (calls.size === 0) underWay.delete(key);
  }
}

/**
 * Holds the call being answered until Cortex can be asked. Rejects with `CortexUnreachableError` when it isn't worth
 * waiting for any longer (`CortexLink.ready`), or the call may no longer be sent.
 */
export async function untilReady(link: HeldLink): Promise<void> {
  const call = current.getStore();
  if (call) {
    assertSendable(link, call);
    if (link.downSince() !== null) joinQueue(call);
  }
  // Outside the call: the connection it has the runner open is everybody's, and lasts longer.
  const ready = await current.exit(() => link.ready(call?.startedAt ?? Date.now(), call?.signal));
  if (call) assertSendable(link, call);
  if (!ready) throw new CortexUnreachableError(`${link.url} can't be reached right now`);
}

/** Holds `call` until every held call that came before it has gone out, or won't. */
async function untilItsTurn(link: HeldLink, call: AgentCall): Promise<void> {
  while (isBehind(call)) {
    await new Promise<void>((resolve) => {
      const look = () => {
        waiting.delete(look);
        resolve();
      };
      waiting.add(look);
    });
    assertSendable(link, call);
  }
}

type HeldLink = Pick<CortexLink, "ask" | "ready" | "connection" | "downSince" | "url">;

/** Asks Cortex at once, in what is left of the time of the agent's call being answered, if one is. */
export async function askInTime(
  link: Pick<CortexLink, "ask" | "connection">,
  method: string,
  params: unknown,
): Promise<unknown> {
  const call = current.getStore();
  if (!call) return link.ask(method, params);
  assertSendable(link, call);
  const left = call.startedAt + call.terms.answerMs - ASK_ENDS_EARLIER_MS - Date.now();
  return link.ask(method, params, Math.min(ASK_WITHIN_MS, left));
}

/**
 * Asks Cortex for an agent, holding the ask while Cortex is away for a short time. `repeat`: asking twice changes nothing
 * more than asking once, so an ask whose answer was lost is made once more. `inTurn`: this is the call's own request, not
 * a question before it, so of the calls that were held it goes out in the order they came, however long each took to get
 * ready. Rejects as `CortexLink.ask` does.
 */
export async function askHeld(
  link: HeldLink,
  method: string,
  params: unknown,
  { repeat = false, inTurn = false }: { repeat?: boolean; inTurn?: boolean } = {},
): Promise<unknown> {
  const call = current.getStore();
  let lost: CortexUnreachableError | null = null;
  for (;;) {
    try {
      await untilReady(link);
      if (call && inTurn) await untilItsTurn(link, call);
    } catch (error) {
      throw lost ?? error;
    }
    const before = call?.mayHaveChanged ?? false;
    const asked = askInTime(link, method, params);
    if (call && inTurn) {
      if (!repeat) call.mayHaveChanged = true;
      leaveQueue(call);
    }
    try {
      return await asked;
    } catch (error) {
      if (call && error instanceof CortexUnreachableError && !error.sent) call.mayHaveChanged = before;
      if (!(error instanceof CortexUnreachableError)) throw error;
      if (lost) throw lost;
      if (error.sent) {
        if (!repeat) throw error;
        lost = error;
      } else if (error instanceof CallNotSentError) {
        throw error;
      } else if (call && inTurn) {
        // The connection had just gone: it is held again, in its place.
        joinQueue(call);
      }
    }
  }
}
