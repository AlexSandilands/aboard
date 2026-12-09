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
 */
export function staleCache<T>(options: {
  ttlMs: number;
  now: () => number;
  keep?: (value: T) => boolean;
  /** A check replaced an answer that had been served stale with a different one. */
  onChange?: () => void;
}): (key: string, read: CacheRead, run: () => Promise<T>) => Promise<T> {
  const { ttlMs, now, keep = () => true, onChange } = options;
  let kept: { key: string; at: number; value: T } | null = null;
  let running: Check<T> | null = null;

  const settle = async (check: Check<T>, at: number): Promise<void> => {
    let value: T;
    try {
      value = await check.result;
    } catch {
      // The callers waiting on it get the error; the old answer stays.
      if (running === check) running = null;
      return;
    }
    // Overtaken by a newer check, whose answer is the one to keep.
    if (running !== check) return;
    running = null;
    if (!keep(value)) return;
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
    const joinable = running?.key === key && (read !== "refresh" || running.forced || !hit);
    const check = joinable ? running! : start(key, read === "refresh", run);
    if (hit && read === "stale") {
      check.servedStale = true;
      return Promise.resolve(hit.value);
    }
    return check.result;
  };
}
