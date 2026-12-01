// Dedupe key helpers shared by the Autopilot contract and the automations' own (prReview.ts), apart so neither
// imports the other.

/**
 * A retried run keeps its row as history under this prefix plus its id, so its old dedupe key is free for the
 * engine to act on again and automations that read keys (rounds, attempts) no longer count it.
 */
export const RETRIED_PREFIX = "retried:";

export const isRetried = (dedupeKey: string): boolean => dedupeKey.startsWith(RETRIED_PREFIX);

/** The key a retired one (`retried:<runId>:<key>`) had before it was retired. */
export const unretiredKey = (dedupeKey: string): string =>
  isRetried(dedupeKey) ? dedupeKey.slice(dedupeKey.indexOf(":", RETRIED_PREFIX.length) + 1) : dedupeKey;
