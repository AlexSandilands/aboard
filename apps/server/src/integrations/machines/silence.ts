import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";

// How long the board keeps asking a machine that doesn't answer (docs/features/remote-machines.md#work-on-the-machine),
// counted in the board's own awake time: what its waits and its failed requests took, never the clock. A board that
// slept for hours while its machine worked hasn't heard silence for hours: it hasn't listened. And while the machine's
// link is still making its first try of its routes (a board just booted, a machine just added), nothing could be
// asked yet, so that time counts only towards a longer bound. A link that has tried every route and failed
// (`unreachable`: the machine is off, the network is down) is silence like any other, and counts towards the grace.

/** How long the board waits, in awake time, for a link still making its first try of its routes. */
export const COMING_UP_MAX_MS = 30 * 60_000;

export interface Silence {
  /**
   * Counts a failed attempt that began at `startedAt` (no more than `capMs` of it, its timeout) and the wait of
   * `waitMs` before the next. `comingUp` says the machine's link was still making its first try of its routes. True
   * once the budget for that kind of attempt is spent.
   */
  failed(attempt: { startedAt: number; capMs: number; waitMs: number; comingUp: boolean }): boolean;
  /** The machine answered: its silence starts again from nothing. */
  answered(): void;
  /** How much of the grace is left, in awake time, for a log line. */
  leftMs(): number;
}

export function createSilence(opts: { graceMs: number; now: () => number; comingUpMaxMs?: number }): Silence {
  const comingUpMax = opts.comingUpMaxMs ?? COMING_UP_MAX_MS;
  let silent = 0;
  let waiting = 0;
  return {
    failed({ startedAt, capMs, waitMs, comingUp }) {
      // A clock that jumped during the attempt (the board slept in it) costs no more than its timeout.
      const spent = Math.min(Math.max(0, opts.now() - startedAt), capMs) + waitMs;
      if (comingUp) waiting += spent;
      else silent += spent;
      return silent > opts.graceMs || waiting > comingUpMax;
    },
    answered() {
      silent = 0;
      waiting = 0;
    },
    leftMs: () => Math.max(0, opts.graceMs - silent),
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
  pump: (
    machineId: string,
  ) => Promise<{ more: boolean; error?: string | null; applied?: number; appliedLogId?: number }>;
  /** Whether the machine's link is still making its first try of its routes; absent counts every failure as silence. */
  comingUp?: (machineId: string) => boolean;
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
  const began = deps.now();
  let failures = 0;
  /** Entries applied by every round, a failed try's earlier rounds too, and the position the first one began after. */
  let applied = 0;
  let after: number | undefined;
  for (;;) {
    const startedAt = deps.now();
    try {
      let result = await deps.pump(machineId);
      const count = (r: typeof result) => {
        applied += r.applied ?? 0;
        if (after === undefined && r.appliedLogId !== undefined) after = r.appliedLogId - (r.applied ?? 0);
      };
      count(result);
      while (result.more && !result.error) {
        result = await deps.pump(machineId);
        count(result);
      }
      const span = after === undefined ? "" : ` (after entry ${after}, now at ${result.appliedLogId})`;
      const tries = failures > 0 ? `, after ${failures} failed tr${failures === 1 ? "y" : "ies"}` : "";
      logInfo(
        deps.log,
        "machines",
        `read the log for ${what}: ${applied} entr${applied === 1 ? "y" : "ies"}${span} in ${elapsed(deps.now() - began)}${tries}`,
      );
      if (!result.error) return true;
      // An entry the board can't read holds replay there until a fix: asking again won't get past it.
      deps.log.warn(`[machines] judging ${what} without the machine's latest changes: ${result.error}`);
      return false;
    } catch (error) {
      failures++;
      const comingUp = deps.comingUp?.(machineId) ?? false;
      if (silence.failed({ startedAt, capMs: ROUND_CAP_MS, waitMs: delay, comingUp })) {
        deps.log.warn(`[machines] judging ${what} without the machine's latest changes: ${messageOf(error)}`);
        return false;
      }
      await deps.sleep(delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }
}
