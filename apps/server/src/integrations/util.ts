import { scrub } from "../logging.ts";

/** Where a module logs: `warn` always; `info` optional, so a logger that only warns still fits (most test fakes). */
export type Logger = Pick<Console, "warn"> & Partial<Pick<Console, "info">>;

/** One info line, `[tag] msg`, with any credential in it masked (logging.ts). */
export function logInfo(log: Logger, tag: string, msg: string): void {
  log.info?.(scrub(`[${tag}] ${msg}`));
}

/** A span for a log line: `8s`, `12m 5s`, `4h 3m`, `2d 1h`. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function mapWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
