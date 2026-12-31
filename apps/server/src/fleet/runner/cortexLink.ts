import type { PairedBoard } from "@repo/contracts";

// How a runner of a Cortex reaches it (ADR 0042): the machine keeps no copies of its tasks, so what its agents and its
// work ask about a task is asked of Cortex, over the connection the runner opened (outward.ts). One link per store: each
// asks for its own board.

/**
 * The connection to Cortex is down, or the server there doesn't take asks. `sent`: the ask went out before the answer was
 * lost (no answer in time, or the socket closed meanwhile), so Cortex may have done what it asked.
 */
export class CortexUnreachableError extends Error {
  constructor(
    message: string,
    readonly sent = false,
  ) {
    super(message);
    this.name = "CortexUnreachableError";
  }
}

/** An agent's call this machine didn't send though Cortex may be there: `message` tells the agent why, and what to do. */
export class CallNotSentError extends CortexUnreachableError {}

/** What an agent is told of a call whose time was over before it was sent, or that only read. */
export const TOO_LATE =
  "This call took so long that it was stopped before it changed anything, and nothing is queued. Make it again.";

/** `error` for a question asked before the call itself: whatever became of the question, the call wasn't sent. */
export const beforeTheCall = (error: CortexUnreachableError): CortexUnreachableError =>
  error.sent ? new CortexUnreachableError(error.message) : error;

/** How long an ask waits by default. */
export const ASK_WITHIN_MS = 60_000;

export interface CortexLink {
  /** Cortex's address, as the user gave it to `connect`. */
  url: string;
  /** Who it is, as it last said. */
  board: PairedBoard;
  /** Since when the connection has been down; null while it is up. */
  downSince(): Date | null;
  /**
   * Asks Cortex for this store's board. Resolves with its result; rejects with Cortex's refusal, or with
   * `CortexUnreachableError` while it can't be reached or doesn't answer in time.
   */
  ask(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  /**
   * Calls Cortex at a path of its own with this machine's credential, which opens the files of commands alone
   * (`isRunnerPath`). For what is too large for the connection. Rejects while the connection is down.
   */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /**
   * Resolves true once Cortex can be asked: at once while the connection is up, else when it is back, which this has the
   * runner try sooner. False when it isn't worth waiting for any longer: too long since `startedAt` or since the
   * connection went down, `signal` aborted, or a refusal that waiting doesn't change. For agents' calls (`askHeld`).
   */
  ready(startedAt: number, signal?: AbortSignal): Promise<boolean>;
  /** Counts the Cortexes this machine was connected to: an agent's call made under one is never sent under another. */
  connection(): number;
  /** Whether Cortex answers which board a call is for (`chooseBoard`): not one of before it. Null while it is down. */
  choosesBoard(): boolean | null;
  /**
   * The number Cortex gave the connection open now (ADR 0048); null while it is down. An answer to an ask came over the
   * connection the ask went out on, which is closed by the time this says another.
   */
  epoch(): number | null;
}

/**
 * What an agent is told when a call went to Cortex and its answer never came back: it may have been made, so repeating
 * a write could make it twice.
 */
function answerLost(link: Pick<CortexLink, "url" | "board">, error: CortexUnreachableError): string {
  return (
    `UNAVAILABLE: ${link.board.name} at ${link.url} got this call, but its answer was lost (${error.message}), so it may ` +
    "have been made. Read what it changes again (get_task, list_tasks) before you repeat it, so nothing is made twice."
  );
}

/**
 * What an agent is told while Cortex can't be reached: the call wasn't sent, nothing is queued, and what to do.
 * `machine` is this machine's name.
 */
function unavailable(link: Pick<CortexLink, "url" | "board" | "downSince">, machine: string): string {
  const since = link.downSince();
  const when = since ? ` since ${since.toISOString().replace(/\.\d+Z$/, "Z")}` : "";
  return (
    `UNAVAILABLE: ${link.board.name} at ${link.url} can't be reached from ${machine}${when}, so nothing on the board can ` +
    "be read or changed from here right now. This call wasn't sent and nothing is queued. Keep working on the code if " +
    "you can, and try the call again in a minute; if it keeps failing, tell the user."
  );
}

/** What an agent is told of a call that Cortex didn't answer: whether it may have been made. */
export function unanswered(
  link: Pick<CortexLink, "url" | "board" | "downSince">,
  machine: string,
  error: CortexUnreachableError,
): string {
  if (error instanceof CallNotSentError) return `UNAVAILABLE: ${error.message}`;
  // Sent and not answered: it may have been made, so the agent looks before it makes it again.
  return error.sent ? answerLost(link, error) : unavailable(link, machine);
}
