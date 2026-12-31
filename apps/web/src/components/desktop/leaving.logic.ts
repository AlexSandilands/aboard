/** Longer than the app waits for the next page, which it calls off by then. */
export const LEAVING_MS = 30_000;

/**
 * A page that has said it can go: it takes no input until it is gone, or until it hears that it stays. The next page can be many
 * seconds away on a slow server, and what is typed meanwhile would go with this one. `block` stops the input and returns
 * what lets it through again, which happens by itself when the app is never heard from.
 */
export function createLeaving(block: () => () => void, waitMs = LEAVING_MS) {
  let letThrough: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stay(): void {
    clearTimeout(timer);
    letThrough?.();
    letThrough = null;
  }
  function leave(): void {
    stay();
    letThrough = block();
    timer = setTimeout(stay, waitMs);
  }
  return { leave, stay };
}
