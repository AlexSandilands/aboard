import { request, type RequestOptions } from "node:http";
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
  /** With a 200, whole. */
  answered: number;
  /** Refused because too many wait (503). */
  refused: number;
  /** Any other answer, and a connection the server dropped. */
  failed: number;
  givenUp: number;
}

const TICK_MS = 5;

/** The status of a whole answer, on a connection of its own; rejects when there is none, or it breaks off. */
const answerOf = (options: RequestOptions): Promise<number> =>
  new Promise((done, reject) => {
    const req = request({ ...options, agent: false }, (res) => {
      res.on("error", reject);
      res.on("end", () => done(res.statusCode!));
      res.resume();
    });
    req.on("error", reject);
    req.end();
  });

/** Floods until `stop`, which gives up those still open and says how they all ended. */
export function startFlood({ port, paths, headers = {}, perSecond, giveUpMs }: Flood): {
  stop: () => Promise<FloodTally>;
} {
  const tally: FloodTally = { asked: 0, answered: 0, refused: 0, failed: 0, givenUp: 0 };
  const stopped = new AbortController();
  const open = new Set<Promise<void>>();
  const ask = () => {
    const path = paths[tally.asked % paths.length]!;
    tally.asked += 1;
    const signal = AbortSignal.any([AbortSignal.timeout(giveUpMs), stopped.signal]);
    const one = answerOf({ host: "127.0.0.1", port, path, headers, signal }).then(
      (status) => void (tally[status === 200 ? "answered" : status === 503 ? "refused" : "failed"] += 1),
      () => void (tally[signal.aborted ? "givenUp" : "failed"] += 1),
    );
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
      stopped.abort();
      await Promise.all(open);
      return tally;
    },
  };
}

/** How long a health check waits, far over a host's ten seconds: how late an answer comes is worth knowing. */
const HEALTH_GIVES_UP_MS = 30_000;

/** How long `/api/health` took, on a connection of its own; rejects when it didn't answer, or not with a 200. */
export async function timeOfHealth(port: number): Promise<number> {
  const from = performance.now();
  const signal = AbortSignal.timeout(HEALTH_GIVES_UP_MS);
  const status = await answerOf({ host: "127.0.0.1", port, path: "/api/health", signal });
  if (status !== 200) throw new Error(`/api/health answered ${status}`);
  return performance.now() - from;
}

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
    health.push(await timeOfHealth(flood.port));
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a thread's port, not a window
  parentPort.postMessage({ ...(await stop()), health } satisfies FloodResult);
}
