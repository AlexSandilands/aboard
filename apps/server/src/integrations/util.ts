import { scrub } from "../logging.ts";

/** Where a module logs: `warn` always; `info` optional, so a logger that only warns still fits (most test fakes). */
export type Logger = Pick<Console, "warn"> & Partial<Pick<Console, "info">>;

/** One info line, `[tag] msg`, with any credential in it masked (logging.ts). */
export function logInfo(log: Logger, tag: string, msg: string): void {
  log.info?.(scrub(`[${tag}] ${msg}`));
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
