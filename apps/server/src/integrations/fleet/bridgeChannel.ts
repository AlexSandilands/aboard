import { randomUUID } from "node:crypto";
import type { BridgeReply, BridgeRequest, BridgeRequestMethod } from "@repo/contracts";
import { ASK_WITHIN_MS, type CortexLink } from "./cortexLink.ts";

// A runner's way to ask its board something (docs/features/fleet.md#asking-the-board). It never
// calls the board: most know no address of it, and over a connection the runner opened only the board asks. So a question
// waits here until the board's next poll of the change log carries it back, and the answer arrives as a request of the board's own.
// A runner of a Cortex asks over its connection instead (ADR 0042), at once, and never waits for a poll.

/** The board polls every few seconds while connected; one that hasn't for this long counts as away. */
const REACHABLE_WITHIN_MS = 20_000;
const ANSWER_WITHIN_MS = 15_000;
/**
 * What a run the board sent here asks: only the board can answer it, so it waits out a short break in the connection,
 * and a tool may take a while itself (a message to a thread in a machine's T3 Code).
 */
const RUN_METHODS: ReadonlySet<BridgeRequestMethod> = new Set(["callRunTool", "findRunPr", "goAhead"]);
const RUN_ANSWER_WITHIN_MS = 60_000;

export class BridgeUnreachableError extends Error {
  constructor() {
    super("The board can't be reached from this machine right now");
    this.name = "BridgeUnreachableError";
  }
}

/** Why work done only while the board was away stopped: the board polled again. */
export class BoardBackError extends Error {
  constructor() {
    super("The board is back, so this machine's stand-in stood down");
    this.name = "BoardBackError";
  }
}

export interface BridgeChannel {
  /** Whether the board polled lately, so a question would reach it. */
  reachable(): boolean;
  /** Notes that the board is here: called on each of its polls. */
  touch(): void;
  /** When the board last polled; null when it hasn't since this runner started. */
  lastPollAt(): Date | null;
  /**
   * How long the board has been away: since its last poll, or since this runner started when it hasn't polled since
   * (so a restart doesn't make a board that polls every few seconds look away for hours).
   */
  awayMs(): number;
  /**
   * Aborted on the board's next poll: work this runner does only while the board is away (its standby Orchestrate)
   * stops then. A fresh signal after each poll.
   */
  untilBoardPolls(): AbortSignal;
  /**
   * Asks the board. Rejects with `BridgeUnreachableError` when it is away or doesn't answer in time; what a run asks
   * waits for a board that is away. To a Cortex, over the connection (`CortexUnreachableError` while it is down).
   */
  request(method: BridgeRequestMethod, params: unknown, timeoutMs?: number): Promise<unknown>;
  /** The questions not yet handed to the board, which are handed over by this call. */
  take(): BridgeRequest[];
  /** The board's answer to a question. One nobody waits for any more is dropped. */
  reply(reply: BridgeReply): void;
  /** Resolves when there is something for the board (`wake`), or after `ms`. */
  wait(ms: number): Promise<void>;
  /** Ends every `wait`: the log grew, or there is a question. */
  wake(): void;
}

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export function createBridgeChannel(
  deps: {
    now?: () => Date;
    /** The Cortex this runner's store works for; null for a board, which asks over the poll. */
    cortex?: () => CortexLink | null;
  } = {},
): BridgeChannel {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  let lastPollAt: number | null = null;
  let back = new AbortController();
  const outgoing: BridgeRequest[] = [];
  const waiting = new Map<string, Waiting>();
  const sleepers = new Set<() => void>();

  const channel: BridgeChannel = {
    reachable: () => lastPollAt !== null && now().getTime() - lastPollAt < REACHABLE_WITHIN_MS,
    touch: () => {
      lastPollAt = now().getTime();
      if (!back.signal.aborted) back.abort(new BoardBackError());
    },
    lastPollAt: () => (lastPollAt === null ? null : new Date(lastPollAt)),
    awayMs: () => Math.max(0, now().getTime() - (lastPollAt ?? startedAt)),
    untilBoardPolls() {
      if (back.signal.aborted) back = new AbortController();
      return back.signal;
    },

    request(method, params, timeoutMs) {
      const cortex = deps.cortex?.() ?? null;
      if (cortex) return cortex.ask(method, params, timeoutMs ?? ASK_WITHIN_MS);
      const forRun = RUN_METHODS.has(method);
      if (!forRun && !channel.reachable()) return Promise.reject(new BridgeUnreachableError());
      const id = randomUUID();
      const answer = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            waiting.delete(id);
            const at = outgoing.findIndex((r) => r.id === id);
            if (at >= 0) outgoing.splice(at, 1);
            reject(new BridgeUnreachableError());
          },
          forRun ? RUN_ANSWER_WITHIN_MS : ANSWER_WITHIN_MS,
        );
        timer.unref();
        waiting.set(id, { resolve, reject, timer });
      });
      outgoing.push({ id, method, params });
      channel.wake();
      return answer;
    },

    take: () => outgoing.splice(0),

    reply(reply) {
      const asked = waiting.get(reply.id);
      if (!asked) return;
      waiting.delete(reply.id);
      clearTimeout(asked.timer);
      if (reply.ok) asked.resolve(reply.result);
      else asked.reject(new Error(reply.error ?? "The board refused"));
    },

    wait(ms) {
      if (outgoing.length > 0) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          sleepers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref();
        sleepers.add(done);
      });
    },

    wake() {
      for (const done of sleepers) done();
    },
  };
  return channel;
}
