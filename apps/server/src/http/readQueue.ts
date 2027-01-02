import type { IncomingMessage } from "node:http";
import { setImmediate } from "node:timers/promises";
import { GITHUB_APP_PATH, SERVER_MOVE_ALLOWED_PATH, SESSION_PATH } from "@repo/contracts";
import type { Context, MiddlewareHandler } from "hono";

// What keeps a Cortex answering while it is asked for more reads than it can do (docs/architecture.md#too-many-reads).
// Everything runs on one thread, so reads that came first would keep a health check, a machine's connection and a change
// waiting until the last of them is done, those nobody waits for any more included. Here one read starts at a time, and
// what else has come in goes before it.

/** The longest that what comes in meanwhile keeps the next read waiting, so that reads go on whatever else there is. */
const TAKE_IN_MS = 250;

export interface ReadQueue {
  /** Something new came in: a connection, or a request on one. */
  arrived(): void;
  /**
   * Goes behind the guard: has a read wait for its turn, and leaves it out once its client has gone. `refusedSince` is the
   * guard's answer to one it wouldn't let in any more: that can be a long time after it did.
   */
  behind(refusedSince: (c: Context) => Response | null): MiddlewareHandler;
}

interface Waiting {
  incoming: IncomingMessage;
  start(wanted: boolean): void;
}

/**
 * Whether nobody waits for a request any more. Node marks the request as soon as its client ends the connection, and the
 * connection as soon as this server drops it, which can be before the request: as it stops, its databases are closed next.
 */
const isGone = ({ incoming }: Waiting): boolean => incoming.destroyed || incoming.socket.destroyed;

/**
 * What goes straight through: the health check, who is signed in, and the pages of connecting GitHub and of a server's
 * move, which change something though they are a GET.
 */
const isStraight = (path: string): boolean =>
  path === "/api/health" ||
  path === SESSION_PATH ||
  path === SERVER_MOVE_ALLOWED_PATH ||
  path.startsWith(`${GITHUB_APP_PATH}/`);

/** One for a server, whatever boards it has: they share the thread. */
export function createReadQueue(): ReadQueue {
  const waiting: Waiting[] = [];
  let arrivals = 0;
  let running = false;

  /**
   * Gives the loop turns until one brings nothing new. One turn isn't enough: Node takes one new connection in a turn, and
   * reads its request in a later one, so a health check would wait behind every connection of the flood before it.
   */
  const takeIn = async () => {
    const from = performance.now();
    // Only the turns after this one look for what has come in.
    await setImmediate();
    let before: number;
    do {
      before = arrivals;
      await setImmediate();
    } while (arrivals !== before && performance.now() - from < TAKE_IN_MS);
  };

  const run = async () => {
    running = true;
    while (waiting.length > 0) {
      await takeIn();
      let next = waiting.shift();
      while (next && isGone(next)) {
        next.start(false);
        next = waiting.shift();
      }
      // Its work follows at once, before the next turn. One that then waits for something holds nobody up.
      next?.start(true);
    }
    running = false;
  };

  return {
    arrived: () => void (arrivals += 1),
    behind: (refusedSince) => async (c, next) => {
      const { method, path } = c.req;
      // None for a call this process makes to itself, such as what a machine asks over its connection.
      const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
      if ((method !== "GET" && method !== "HEAD") || !incoming || isStraight(path)) return next();
      const wanted = await new Promise<boolean>((start) => {
        waiting.push({ incoming, start });
        if (!running) void run();
      });
      // Nobody gets this: 499 is what proxies log for a client that closed its request.
      if (!wanted) return new Response(null, { status: 499 });
      return refusedSince(c) ?? next();
    },
  };
}
