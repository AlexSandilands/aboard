import { AsyncLocalStorage } from "node:async_hooks";

// What lets several boards' stores on one runner do a thing once for the machine (docs/features/fleet.md#one-machine-many-boards):
// one timer they all hang on, one read for all who ask together, and one queue for what must not overlap. Each store still
// takes only its own part of an answer.

export interface SharedTimers {
  /**
   * Runs `job` every `ms` on the timer named `name`, which starts with its first job and stops with its last. Jobs on
   * one timer run in the same turn, so what they read together is read once (`createJoinedReads`). Returns what takes
   * the job off it again.
   */
  every(name: string, ms: number, job: () => void): () => void;
}

export function createSharedTimers(): SharedTimers {
  const timers = new Map<string, { timer: NodeJS.Timeout; jobs: Set<{ run: () => void }> }>();
  return {
    every(name, ms, job) {
      let shared = timers.get(name);
      if (!shared) {
        const jobs = new Set<{ run: () => void }>();
        const tick = () => {
          for (const each of jobs) {
            try {
              each.run();
            } catch (error) {
              // One board's failure must not keep the others from theirs.
              console.error(`[timer] ${name}:`, error);
            }
          }
        };
        shared = { timer: setInterval(tick, ms).unref(), jobs };
        timers.set(name, shared);
      }
      const { timer, jobs } = shared;
      // Each in its own board's context: the prefix of its log lines (logging.ts), not that of the first on the timer.
      const mine = { run: AsyncLocalStorage.bind(job) };
      jobs.add(mine);
      return () => {
        if (!jobs.delete(mine) || jobs.size > 0) return;
        clearInterval(timer);
        timers.delete(name);
      };
    },
  };
}

/**
 * Reads the same thing once for everyone who asks in one turn, by key. Who asks once a read has started gets one of
 * their own, at once: an answer must never be from before it was asked for (`LinkStatusReply` is stamped as of the ask),
 * and nobody should wait out somebody else's slow read before theirs begins.
 */
export function createJoinedReads<T>(): (key: string, read: () => Promise<T>) => Promise<T> {
  const open = new Map<string, Promise<T>>();
  return (key, read) => {
    const joined = open.get(key);
    if (joined) return joined;
    const mine = Promise.resolve().then(() => {
      open.delete(key);
      return read();
    });
    open.set(key, mine);
    return mine;
  };
}

/**
 * Lets those who come within `ms` of the first go on in the same turn, so that what they then read is joined
 * (`createJoinedReads`): Cortex's boards each ask on their own, a few milliseconds apart.
 */
export function createGathering(ms: number): () => Promise<void> {
  let gathering: Promise<void> | null = null;
  return () =>
    (gathering ??= new Promise((resolve) => {
      setTimeout(() => {
        gathering = null;
        resolve();
      }, ms);
    }));
}

/**
 * How long to wait, of about `ms`, for the wait to end when every other one of `ms` on this computer does, whenever each
 * began: on the next multiple of `ms` on the clock.
 */
export function untilShared(ms: number, now = Date.now()): number {
  const left = ms - (now % ms);
  // A timer may fire a moment early. The next wait isn't for that moment, but for the end after it.
  return left < ms / 32 ? left + ms : left;
}

/** Runs one job after another, in the order they were asked for. A job that fails doesn't stop the next. */
export type Turns = <T>(job: () => Promise<T>) => Promise<T>;

export function createTurns(): Turns {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const mine = last.then(job);
    last = mine.catch(() => undefined);
    return mine;
  };
}
