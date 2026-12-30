import { availableParallelism } from "node:os";

/**
 * The `maxWorkers` of every Vitest config. Vitest starts a worker for almost every thread, so two runs at once (two
 * agents at work on one machine) ask for twice what it has. Outside CI a run takes three eighths: the most that kept
 * two full runs within a 16-thread machine, at 6 each. One run alone is about a fifth slower for it; with 8 each, two
 * runs peaked at a load of 21. CI has a runner to itself and keeps Vitest's own count, except on Windows, which leaves
 * one thread for the processes the server suite starts: starting them is slow there, and with a worker per thread the
 * tests starve each other and time out.
 *
 * `VITEST_MAX_WORKERS` still sets the count: Vitest reads it itself, over any config.
 */
export function testWorkers({
  ci = Boolean(process.env.CI),
  platform = process.platform,
  threads = availableParallelism(),
}: { ci?: boolean; platform?: NodeJS.Platform; threads?: number } = {}): { maxWorkers?: number } {
  if (!ci) return { maxWorkers: Math.max(2, Math.floor((threads * 3) / 8)) };
  return platform === "win32" ? { maxWorkers: Math.max(1, threads - 1) } : {};
}
