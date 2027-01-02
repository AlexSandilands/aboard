import { request } from "node:http";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// A flood of reads that their client gives up on, as windows of a board did on 2 January 2027
// (docs/features/cortex.md#a-server-too-busy-to-answer). Node's own modules only: it also runs as a worker thread, which
// takes this file as it is.

export interface Flood {
  port: number;
  /** Asked for in turn, each on a connection of its own. */
  paths: string[];
  headers?: Record<string, string>;
  /** How many are asked for, spread evenly. */
  perSecond: number;
  /** How long each waits before its client closes the connection. */
  giveUpMs: number;
}

export interface FloodTally {
  asked: number;
  answered: number;
  givenUp: number;
}

const TICK_MS = 5;

/** Floods until `stop`, which waits for the last of them and says how they ended. */
export function startFlood({ port, paths, headers = {}, perSecond, giveUpMs }: Flood): {
  stop: () => Promise<FloodTally>;
} {
  const tally: FloodTally = { asked: 0, answered: 0, givenUp: 0 };
  const open = new Set<Promise<void>>();
  const ask = () => {
    const path = paths[tally.asked % paths.length]!;
    tally.asked += 1;
    const one = new Promise<void>((done) => {
      const req = request(
        { host: "127.0.0.1", port, path, headers, agent: false, signal: AbortSignal.timeout(giveUpMs) },
        (res) => {
          res.on("error", () => {});
          res.on("end", () => (tally.answered += 1));
          res.on("close", done);
          res.resume();
        },
      );
      req.on("error", () => {
        tally.givenUp += 1;
        done();
      });
      req.end();
    });
    open.add(one);
    void one.then(() => open.delete(one));
  };
  const from = performance.now();
  const timer = setInterval(() => {
    const due = ((performance.now() - from) / 1000) * perSecond;
    while (tally.asked < due) ask();
  }, TICK_MS);
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all(open);
      return tally;
    },
  };
}

/** How long one answer took, on a connection of its own; rejects when there was none. */
export const timeOf = (port: number, path: string): Promise<number> =>
  new Promise((done, reject) => {
    const from = performance.now();
    const req = request({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      res.on("end", () => done(performance.now() - from));
      res.resume();
    });
    req.on("error", reject);
    req.end();
  });

export interface FloodResult extends FloodTally {
  /** How long each answer of `/api/health` took meanwhile, in ms. */
  health: number[];
}

type Given = { flood: Flood; forMs: number };

/** `startFlood` for `forMs` from a thread of its own, as the server a test floods keeps the test's own thread busy. */
export function floodFromOutside(flood: Flood, forMs: number): Promise<FloodResult> {
  return new Promise((done, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { flood, forMs } satisfies Given });
    worker.once("message", done);
    worker.once("error", reject);
  });
}

if (!isMainThread && parentPort && (workerData as Partial<Given> | null)?.flood) {
  const { flood, forMs } = workerData as Given;
  const { stop } = startFlood(flood);
  const until = performance.now() + forMs;
  const health: number[] = [];
  while (performance.now() < until) {
    await new Promise((next) => setTimeout(next, 100));
    health.push(await timeOf(flood.port, "/api/health"));
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a thread's port, not a window
  parentPort.postMessage({ ...(await stop()), health } satisfies FloodResult);
}
