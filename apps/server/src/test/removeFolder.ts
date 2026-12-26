import { rm } from "node:fs/promises";

/**
 * Removes a test's folder, trying again while something still holds it: on Windows a process or an open file in it
 * refuses that (EPERM) until it is gone. Never `rmSync` for this: its retries block the process, so a child that waits
 * on this one (its input to end, its output to be read) can't finish however long they go on (#349).
 */
export const removeFolder = (dir: string): Promise<void> =>
  rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
