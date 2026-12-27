import { AsyncLocalStorage } from "node:async_hooks";

// What lets several boards' stores on one runner do a thing once for the machine (docs/features/fleet.md#one-machine-many-boards):
// one timer they all hang on, one read they all wait for, and one queue for what must not overlap. Each store still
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
 * Reads the same thing once for everyone who asks before the read starts, by key. One runs at a time for a key: who asks
 * while it runs shares the next one, since an answer must never be from before it was asked for (`LinkStatusReply`
 * is stamped as of the ask).
 */
export function createJoinedReads<T>(): (key: string, read: () => Promise<T>) => Promise<T> {
  const lanes = new Map<string, { running: Promise<unknown> | null; next: Promise<T> | null }>();
  return (key, read) => {
    const lane = lanes.get(key) ?? { running: null, next: null };
    lanes.set(key, lane);
    if (lane.next) return lane.next;
    const mine: Promise<T> = Promise.resolve(lane.running)
      .catch(() => undefined)
      .then(() => {
        lane.next = null;
        lane.running = mine;
        return read();
      })
      .finally(() => {
        lane.running = null;
        if (!lane.next) lanes.delete(key);
      });
    lane.next = mine;
    return mine;
  };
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
