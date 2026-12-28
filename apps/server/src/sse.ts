import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "./bus.ts";

/**
 * GET /events — opens with `ready` and the board's revision (`BOARD_REVISION_HEADER`), then streams every BoardEvent as an SSE `message` with a JSON body. The stream ends once `allowed` says no,
 * which is asked before anything is sent, and when the board stops running.
 */
export function registerSse(app: Hono, bus: EventBus, allowed: (c: Context) => boolean = () => true): void {
  app.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      const queue: string[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = bus.subscribe((event) => {
        queue.push(JSON.stringify(event));
        wake?.();
      });
      // Together with the listener, so every event is either counted here or sent.
      const { revision } = bus;
      const forget = bus.onEnd(() => wake?.());
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      await stream.writeSSE({ event: "ready", data: JSON.stringify({ revision }) });
      while (!stream.aborted && !bus.ended) {
        if (queue.length === 0) {
          // Heartbeat keeps proxies and the browser from timing out idle streams.
          let heartbeat: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            new Promise<void>((resolve) => (wake = resolve)),
            new Promise<void>((resolve) => (heartbeat = setTimeout(resolve, 25_000))),
          ]);
          clearTimeout(heartbeat);
          wake = null;
          if (bus.ended || !allowed(c)) break;
          if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
          continue;
        }
        if (!allowed(c)) break;
        const data = queue.shift()!;
        await stream.writeSSE({ data });
      }
      unsubscribe();
      forget();
    }),
  );
}
