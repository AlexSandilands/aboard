// Long work on the server's one thread, written once and run in either of two ways: a generator that yields wherever it
// may be interrupted, run through at once by a command, or in pieces by a server that has requests to answer meanwhile.

/** Work that yields wherever something else may have its turn, and returns its result. */
export type Pieces<T> = Generator<void, T, void>;

/** How long a piece may keep the thread before the rest of the server gets its turn. */
const PIECE_MS = 10;

/** The global one, so that a test's clock runs it too. */
const nextTurn = () => new Promise<void>((resolve) => void setImmediate(resolve));

export function allAtOnce<T>(work: Pieces<T>): T {
  for (;;) {
    const { done, value } = work.next();
    if (done) return value;
  }
}

/**
 * To be awaited between parts of long work: gives the rest of the server its turn once this kept the thread long enough.
 * True when it did, so that anything may have changed.
 */
export function takingTurns(): () => Promise<boolean> {
  let from = performance.now();
  return async () => {
    if (performance.now() - from < PIECE_MS) return false;
    await nextTurn();
    from = performance.now();
    return true;
  };
}

/** Runs its first piece before it returns. What the work reads later may have changed since. */
export async function inPieces<T>(work: Pieces<T>): Promise<T> {
  const turn = takingTurns();
  for (;;) {
    const { done, value } = work.next();
    if (done) return value;
    await turn();
  }
}
