// How long either end of a machine's connection waits before trying again (docs/features/fleet.md#routes): Cortex
// between tries of a route, and a runner between tries of its connection out.

const RETRY_BASE_MS = 2_000;
/** The longest wait between tries of a route that keeps failing. */
export const LINK_RETRY_MAX_MS = 5 * 60_000;

/** The wait before try `failures + 1` of a route: 2s, 4s, 8s, … up to five minutes. */
export const retryDelayMs = (failures: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), LINK_RETRY_MAX_MS);

/**
 * A wait a little shorter than `ms`, another one each time (three quarters of it at least). For what is done again and
 * again for every machine: after a restart or an update they all start at once, and would stay in step from then on,
 * each round of a hundred machines in one go.
 */
export const outOfStep = (ms: number): number => Math.round(ms * (0.75 + Math.random() / 4));
