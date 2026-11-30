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
