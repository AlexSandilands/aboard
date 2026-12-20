// How long either end of a machine's connection waits before trying again (docs/features/fleet.md#routes): Cortex
// between tries of a route, and a runner between tries of its connection out.

const RETRY_BASE_MS = 2_000;
/** The longest wait between tries of a route that keeps failing. */
export const LINK_RETRY_MAX_MS = 5 * 60_000;

/** The wait before try `failures + 1` of a route: 2s, 4s, 8s, … up to five minutes. */
export const retryDelayMs = (failures: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), LINK_RETRY_MAX_MS);
