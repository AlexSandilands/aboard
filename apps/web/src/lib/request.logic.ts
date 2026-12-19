// How a form treats the request it sent: an edit while it runs would detach the page from its answer (a permission
// link, a new board's address) or send a second one, so the form is locked until it settles, and an edit after it
// failed clears the error alone.

interface Request {
  isPending: boolean;
  isError: boolean;
  reset: () => void;
}

/** Call on each edit of a form: clears a failed request's error, and leaves one that is still running alone. */
export function clearSettledError(request: Request): void {
  if (!request.isPending && request.isError) request.reset();
}

/** What a read the page decides on stands at: an answer, a failure to read it, or neither yet. */
export type ReadState = "known" | "failed" | "loading";

/**
 * An answer read earlier still stands when reading it again fails; with none, a failure is not "nothing there", which
 * is what an empty answer would say.
 */
export function readState(query: { data: unknown; error: unknown }): ReadState {
  if (query.data !== undefined) return "known";
  return query.error ? "failed" : "loading";
}

/**
 * Whether a preview the user acts on is the current one: answered, not failed, and not being read again. A failed
 * read keeps the earlier answer, which must not let the action go ahead on it.
 */
export function currentAnswer(query: { data: unknown; error: unknown; isFetching: boolean }): boolean {
  return query.data !== undefined && !query.error && !query.isFetching;
}

/**
 * A code that arrives after the window it was made for was closed is cancelled at once: closing promised that, and
 * the code would otherwise stay good for ten minutes. A cancel that fails leaves it to run out.
 */
export async function cancelIfClosed<T extends { id: string }>(
  made: Promise<T>,
  wanted: () => boolean,
  cancel: (id: string) => Promise<unknown>,
): Promise<T> {
  const code = await made;
  if (!wanted()) await cancel(code.id).catch(() => undefined);
  return code;
}
