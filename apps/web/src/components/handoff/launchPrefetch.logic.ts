import { QueryObserver, type QueryClient, type QueryObserverOptions } from "@tanstack/react-query";

/** How long the task panel must stay on one task before its hand-off dialogs' options load, so clicking through tasks fires nothing. */
export const PANEL_PREFETCH_DELAY_MS = 800;
/** How long the pointer (or focus) must rest on a hand-off trigger before the options load, so sweeping over cards fires nothing. */
export const HOVER_PREFETCH_DELAY_MS = 150;

/** Which of a task's launch dialogs the hand-off menu offers, so only those are loaded ahead of a click. */
export type OfferedLaunchDialogs = { t3: boolean; session: boolean };

/**
 * What HandoffMenu offers, for the menu and the prefetches alike. `heldT3` is the entry of a thread that starts on the
 * machine holding the task (useHeldT3Entry; null when it starts in the board's own T3 Code); its options load only
 * once it is on. `sessionClis` are the CLIs a session can start in.
 */
export function offeredLaunchDialogs({
  canStartT3,
  heldT3,
  sessionClis,
}: {
  canStartT3: boolean;
  heldT3: { enabled: boolean } | null;
  sessionClis: readonly unknown[];
}): OfferedLaunchDialogs {
  const t3 = heldT3 === null ? canStartT3 : heldT3.enabled;
  return { t3, session: sessionClis.length > 0 };
}

// oxlint-disable-next-line typescript/no-explicit-any -- each query has its own data type; only the cache entry matters here
type AnyQuery = QueryObserverOptions<any, any, any, any, any>;

/**
 * After `delayMs`, loads `queries` and keeps them in the cache (an observer, like a mounted useQuery) until the
 * returned function is called. Calling it before the delay loads nothing.
 */
export function keepQueriesWarm(client: QueryClient, queries: readonly AnyQuery[], delayMs: number): () => void {
  let unsubscribes: Array<() => void> = [];
  const timer = setTimeout(() => {
    unsubscribes = queries.map((options) => new QueryObserver(client, options).subscribe(() => {}));
  }, delayMs);
  return () => {
    clearTimeout(timer);
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribes = [];
  };
}

/** Runs what it was armed with once it has stayed armed for `delayMs` (a hover or focus that rests). */
export function delayedTrigger(delayMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const arm = (fire: () => void) => {
    disarm();
    timer = setTimeout(() => {
      timer = null;
      fire();
    }, delayMs);
  };
  return { arm, disarm };
}
