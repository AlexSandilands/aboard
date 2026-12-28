/**
 * Timeout for a test that runs real processes (git, a shell, a CLI). Each one costs 0.2s to several seconds to
 * start on a busy Windows machine (antivirus scans, other workers), so a test that runs a dozen needs far more
 * than vitest's default. The limit only matters when something hangs, so it is generous.
 */
export const PROCESS_TEST_TIMEOUT = 120_000;

/**
 * Options for a `vi.waitFor` on something real processes (git, a shell, a CLI) produce. Its default second is far
 * too short for those on a busy Windows runner (CI 552 failed on a clone still receiving objects).
 */
export const PROCESS_WAIT = { timeout: 15_000, interval: 100 } as const;

/**
 * Timeout for a test that writes real database files: each one it opens runs every migration on disk, or is flushed to
 * it (an update's copy), which on a busy Windows runner has taken longer than the default 15s (CI 614, 629, #405). Like
 * the others, it only matters when something hangs.
 */
export const DISK_TEST_TIMEOUT = 60_000;

/**
 * Options for a `vi.waitFor` on what real servers, sockets or background work produce. On a busy Windows runner a step
 * that takes milliseconds here has taken several seconds, past the default second (#319's held bring). Under the
 * default test timeout, so the wait, not the test, says what never came.
 */
export const SERVER_WAIT = { timeout: 10_000, interval: 50 } as const;
