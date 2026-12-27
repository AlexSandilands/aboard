/**
 * How a caller wants an expired answer: `stale` takes it as it is while a new check runs behind it, `current` waits
 * for that check (for an answer that goes into another cache), and `refresh` asks for a check even before expiry.
 */
export type CacheRead = "stale" | "current" | "refresh";

/** An answer apart from when it was made, which differs on every check. */
const contentOf = (value: unknown): string =>
  JSON.stringify(value, (key, field: unknown) => (key === "checkedAt" || key === "scannedAt" ? undefined : field));

interface Check<T> {
  key: string;
  result: Promise<T>;
  forced: boolean;
  /** Someone was given the old answer instead of waiting, so is told if this one differs. */
  servedStale: boolean;
}

/**
 * One slow check's last answer, kept under a key for `ttlMs`. Only an answer for the same key is served stale: another
 * key waits. One check runs at a time and later callers join it, except that a `refresh` doesn't settle for a check
 * already running behind a stale answer, which may predate whatever the user just fixed. A check that fails (it throws,
 * or `keep` rejects its answer) leaves the old answer in place, and the next call tries again.
 *
 * With `retryFailedMs`, an answer `keep` rejects is kept too, as the key's last failure, so a check that keeps failing
 * (a signed-out or hanging CLI) doesn't make every caller wait for it: until a check succeeds, callers other than a
 * `refresh` get the last good answer if a `stale` read has one, else the failure, at once, while one check is retried
 * behind it at most once per `retryFailedMs`.
 */
export function staleCache<T>(options: {
  ttlMs: number;
  now: () => number;
  keep?: (value: T) => boolean;
  /** Keep an answer `keep` rejects, serve it, and retry it behind the served answer no more often than this. */
  retryFailedMs?: number;
  /** A check replaced an answer that had been served stale with a different one. */
  onChange?: () => void;
}): (key: string, read: CacheRead, run: () => Promise<T>) => Promise<T> {
  const { ttlMs, now, keep = () => true, retryFailedMs, onChange } = options;
  let kept: { key: string; at: number; value: T } | null = null;
  /** The last check's answer when `keep` rejected it: always newer than `kept`, since a kept answer clears it. */
  let failed: { key: string; at: number; value: T } | null = null;
  let running: Check<T> | null = null;

  const settle = async (check: Check<T>, at: number): Promise<void> => {
    let value: T;
    try {
      value = await check.result;
    } catch {
      // The callers waiting on it get the error; the old answer stays.
      if (running !== check) return;
      running = null;
      // A retry that throws still counts as one, so it isn't run again on every call.
      if (failed?.key === check.key) failed = { ...failed, at: now() };
      return;
    }
    // Overtaken by a newer check, whose answer is the one to keep.
    if (running !== check) return;
    running = null;
    if (!keep(value)) {
      // Timed from when it failed, so a check that hangs until its timeout still waits `retryFailedMs` between tries.
      if (retryFailedMs !== undefined) failed = { key: check.key, at: now(), value };
      return;
    }
    failed = null;
    const old = kept;
    kept = { key: check.key, at, value };
    if (check.servedStale && old?.key === check.key && contentOf(old.value) !== contentOf(value)) onChange?.();
  };

  const start = (key: string, forced: boolean, run: () => Promise<T>): Check<T> => {
    const at = now();
    const servedStale = running?.key === key && running.servedStale;
    const check: Check<T> = { key, result: run(), forced, servedStale };
    running = check;
    // Subscribed before any caller's await, so the answer is kept by the time they resume.
    void settle(check, at);
    return check;
  };

  return (key, read, run) => {
    const hit = kept?.key === key ? kept : null;
    if (hit && read !== "refresh" && now() - hit.at < ttlMs) return Promise.resolve(hit.value);
    const failure = read !== "refresh" && failed?.key === key ? failed : null;
    if (failure) {
      // Waiting would most likely only get the same failure again, so serve what there is and retry behind it.
      if (running?.key !== key && now() - failure.at >= (retryFailedMs ?? 0)) start(key, false, run).servedStale = true;
      return Promise.resolve(hit && read === "stale" ? hit.value : failure.value);
    }
    const joinable = running?.key === key && (read !== "refresh" || running.forced || !hit);
    const check = joinable ? running! : start(key, read === "refresh", run);
    if (hit && read === "stale") {
      check.servedStale = true;
      return Promise.resolve(hit.value);
    }
    return check.result;
  };
}

/** Several answers of one kind, each with a `staleCache` of its own by `slot`: boards on one machine that ask alike share one. */
export interface SharedCache<T> {
  read(slot: string, key: string, read: CacheRead, run: () => Promise<T>): Promise<T>;
  /** Tells `listener` when a check replaced an answer that had been served stale. Returns what stops that. */
  onChange(listener: () => void): () => void;
}

/** Past this many, the slot asked for longest ago goes: a setting changed back and forth leaves few behind. */
const SLOTS_MAX = 16;

export function createSharedCache<T>(
  optionsOf: (slot: string) => Omit<Parameters<typeof staleCache<T>>[0], "onChange">,
): SharedCache<T> {
  const slots = new Map<string, ReturnType<typeof staleCache<T>>>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    read(slot, key, read, run) {
      const cache = slots.get(slot) ?? staleCache<T>({ ...optionsOf(slot), onChange: changed });
      slots.delete(slot);
      slots.set(slot, cache);
      if (slots.size > SLOTS_MAX) slots.delete(slots.keys().next().value!);
      return cache(key, read, run);
    },
    onChange(listener) {
      const mine = () => listener();
      listeners.add(mine);
      return () => void listeners.delete(mine);
    },
  };
}
