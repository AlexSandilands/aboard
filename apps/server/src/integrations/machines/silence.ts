import { messageOf, type Logger } from "../util.ts";

// How long the board keeps asking a machine that doesn't answer (docs/features/remote-machines.md#work-on-the-machine),
// counted in the board's own awake time: what its waits and its failed requests took, never the clock. A board that
// slept for hours while its machine worked hasn't heard silence for hours: it hasn't listened. And while the machine's
// routes aren't up at all (an ssh tunnel opening again after a resume, a board just booted), nothing has been asked,
// so that time counts only towards a far longer bound, which stops a machine that is gone from holding a run forever.

/** How long the board waits for a machine that isn't connected, in awake time, before it gives up anyway. */
export const UNCONNECTED_MAX_MS = 2 * 60 * 60_000;

export interface Silence {
  /**
   * Counts a failed attempt that began at `startedAt` (no more than `capMs` of it, its timeout) and the wait of
   * `waitMs` before the next. `connected` says whether the machine's link was up for it. True once the budget for
   * that kind of attempt is spent.
   */
  failed(attempt: { startedAt: number; capMs: number; waitMs: number; connected: boolean }): boolean;
  /** The machine answered: its silence starts again from nothing. */
  answered(): void;
}

export function createSilence(opts: { graceMs: number; now: () => number; unconnectedMaxMs?: number }): Silence {
  const unconnectedMax = opts.unconnectedMaxMs ?? UNCONNECTED_MAX_MS;
  let silent = 0;
  let unconnected = 0;
  return {
    failed({ startedAt, capMs, waitMs, connected }) {
      // A clock that jumped during the attempt (the board slept in it) costs no more than its timeout.
      const spent = Math.min(Math.max(0, opts.now() - startedAt), capMs) + waitMs;
      if (connected) silent += spent;
      else unconnected += spent;
      return silent > opts.graceMs || unconnected > unconnectedMax;
    },
    answered() {
      silent = 0;
      unconnected = 0;
    },
  };
}

/** How long the board keeps trying to read a machine's log once a job's end is known, in awake time. */
export const CATCH_UP_MS = 15 * 60_000;
/** The most one failed round of a machine's log counts for: it sends a few requests, each with its own timeout. */
const ROUND_CAP_MS = 60_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

export interface CatchUpDeps {
  /** One round of the machine's log: the board's copy of its tasks catches up with what was done there. */
  pump: (machineId: string) => Promise<{ more: boolean; error?: string | null }>;
  /** Whether the machine's link is up; absent counts every failure. */
  connected?: (machineId: string) => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
}

/**
 * Reads the machine's log until there is nothing more, tried again while it can't be reached, for CATCH_UP_MS of awake
 * silence; an entry the board can't read ends it at once. An agent's own moves (out of Planned) reach the board this
 * way, and a job that has ended must be judged by them. Never throws: once the budget is spent, what the board has is
 * what it judges by (`what` says what).
 */
export async function catchUp(deps: CatchUpDeps, machineId: string, what: string): Promise<boolean> {
  const silence = createSilence({ graceMs: CATCH_UP_MS, now: deps.now });
  let delay = RETRY_MIN_MS;
  for (;;) {
    const startedAt = deps.now();
    try {
      let result = await deps.pump(machineId);
      while (result.more && !result.error) result = await deps.pump(machineId);
      if (!result.error) return true;
      // An entry the board can't read holds replay there until a fix: asking again won't get past it.
      deps.log.warn(`[machines] judging ${what} without the machine's latest changes: ${result.error}`);
      return false;
    } catch (error) {
      const connected = deps.connected?.(machineId) ?? true;
      if (silence.failed({ startedAt, capMs: ROUND_CAP_MS, waitMs: delay, connected })) {
        deps.log.warn(`[machines] judging ${what} without the machine's latest changes: ${messageOf(error)}`);
        return false;
      }
      await deps.sleep(delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }
}
