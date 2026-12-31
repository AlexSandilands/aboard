import { vi } from "vitest";

/**
 * Moves the clock on, real or fake, so stamps taken before and after differ. Stamps are in milliseconds, and a fast
 * computer does several things in one that never share one in use, such as two passes of Sail.
 */
export function nextMillisecond(): void {
  const now = Date.now();
  if (vi.isFakeTimers()) vi.setSystemTime(now + 1);
  else while (Date.now() <= now);
}
