/** How much of a copy is on its way at a time: the parts read into memory, and what a slow line has queued. */
export interface AtOnce {
  parts: number;
  bytes: number;
}

/**
 * Sends `items` in order, several at once within `limits`; one larger than the limit goes alone. Rejects with the first
 * failure, or as soon as `signal` aborts, with its reason: nothing more is sent then, and what is on its way isn't waited
 * for, as an answer may take minutes to not come.
 */
export function sendAtOnce<T extends { bytes: number }>(
  items: readonly T[],
  send: (item: T) => Promise<void>,
  limits: AtOnce,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let next = 0;
    let going = 0;
    let bytes = 0;
    let over = false;
    const end = (settle: () => void) => {
      if (over) return;
      over = true;
      signal.removeEventListener("abort", stop);
      settle();
    };
    const stop = () => end(() => reject(signal.reason as Error));
    const sendOne = async (item: T) => {
      try {
        await send(item);
      } catch (error) {
        return end(() => reject(error));
      }
      going -= 1;
      bytes -= item.bytes;
      if (!over) fill();
    };
    const fill = () => {
      while (next < items.length && going < limits.parts) {
        const item = items[next]!;
        if (going > 0 && bytes + item.bytes > limits.bytes) break;
        next += 1;
        going += 1;
        bytes += item.bytes;
        void sendOne(item);
      }
      if (going === 0 && next === items.length) end(resolve);
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    fill();
  });
}
