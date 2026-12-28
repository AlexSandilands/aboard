import { useEffect, useState } from "react";
import { onPageVisibility, pageHidden } from "~/state/hiddenPage";

/**
 * The clock, re-read every `intervalMs` while `enabled`, for countdowns. Switched on, it reads the clock straight
 * away (in a zero-delay timeout, not during the effect), so a value kept from while it was off is never shown. It stops
 * while the page is hidden, and is right again as it is shown.
 */
export function useNow(intervalMs: number, enabled = true): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!enabled) return;
    const tick = () => setNow(new Date());
    const first = setTimeout(tick, 0);
    let timer: ReturnType<typeof setInterval> | undefined;
    const run = () => {
      clearInterval(timer);
      timer = pageHidden() ? undefined : setInterval(tick, intervalMs);
    };
    run();
    const stopWatching = onPageVisibility(() => {
      run();
      if (!pageHidden()) tick();
    });
    return () => {
      stopWatching();
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [intervalMs, enabled]);
  return now;
}
