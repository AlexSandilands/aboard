/**
 * A clock many components share: one timer, while anything follows it and the page is seen. `now` only moves with a
 * tick, so that everything drawn between two of them agrees.
 */
export function createClock({
  everyMs,
  hidden,
  onVisibility,
}: {
  everyMs: number;
  hidden: () => boolean;
  /** Calls the listener each time the page is shown or hidden, and returns the cleanup. */
  onVisibility: (listener: () => void) => () => void;
}) {
  const followers = new Set<() => void>();
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopWatching: (() => void) | undefined;
  const tick = () => {
    now = Date.now();
    for (const follower of followers) follower();
  };
  const run = () => {
    clearInterval(timer);
    timer = hidden() ? undefined : setInterval(tick, everyMs);
  };
  return {
    now: (): number => {
      // Nobody has kept it going, so it stands where the last one left it.
      if (followers.size === 0 && Date.now() - now >= everyMs) now = Date.now();
      return now;
    },
    subscribe: (follower: () => void): (() => void) => {
      if (followers.size === 0) {
        run();
        stopWatching = onVisibility(() => {
          run();
          if (!hidden()) tick();
        });
      }
      followers.add(follower);
      return () => {
        followers.delete(follower);
        if (followers.size > 0) return;
        clearInterval(timer);
        stopWatching?.();
      };
    },
  };
}
