/** The two History methods that write the URL. */
type UrlWriter = Pick<History, "pushState" | "replaceState">;

export interface UrlHold {
  /** Holds every URL write from now until `release`, or `ms` at most. */
  hold(ms: number): void;
  /** Makes the held writes, in order, and stops holding. */
  release(): void;
  /** Forgets the held writes and stops holding. */
  drop(): void;
}

/** What `whenReady` needs of a View Transition. */
interface Readies {
  ready: Promise<unknown>;
}

/**
 * Calls `done` once `transition` is ready or skipped, unless another transition has taken over by then: a transition
 * started over a running one skips it, and the new one is still capturing its snapshots. Then it waits for that one
 * instead, and so on. `active` is the transition running now (`document.activeViewTransition`).
 */
export function whenReady(transition: Readies, active: () => Readies | null | undefined, done: () => void) {
  const settled = () => {
    const next = active();
    if (next && next !== transition) whenReady(next, active, done);
    else done();
  };
  transition.ready.then(settled, settled);
}

/**
 * Wraps `history`'s pushState and replaceState so their writes can be held back and made later, in order (see
 * installUrlHold in boardMotion.ts for why). Outside a hold they write straight through.
 */
export function wrapUrlWrites(history: UrlWriter, schedule: (run: () => void, ms: number) => unknown): UrlHold {
  let held: Array<() => void> | null = null;
  // Which hold a timer belongs to, so an earlier hold's timer can't end a later one.
  let generation = 0;
  for (const method of ["pushState", "replaceState"] as const) {
    const write = history[method];
    history[method] = function (this: unknown, ...args: Parameters<History["pushState"]>) {
      if (!held) return write.apply(this, args);
      held.push(() => write.apply(this, args));
    };
  }
  const release = () => {
    const writes = held ?? [];
    held = null;
    for (const write of writes) write();
  };
  return {
    hold(ms) {
      held ??= [];
      const mine = ++generation;
      schedule(() => mine === generation && release(), ms);
    },
    release,
    drop() {
      held = null;
    },
  };
}
