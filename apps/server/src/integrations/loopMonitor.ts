import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { FLEET_CHANGES_PATH, FLEET_JOBS_PATH } from "@repo/contracts";

// Event-loop stall monitor (docs/architecture.md#event-loop-stalls). Anything that keeps the main thread busy delays
// every request, so a 12 ms task fetch can take a second. A drift timer notices each stall and logs it, at most one
// line a minute, with the labels of the jobs (`track`) that ran during it, the longest first with how long it had, so
// the line names its cause.

/** A stall at least this long is logged. */
export const STALL_MS = 200;
/** At most one stall line this often; stalls in between are counted into the next line. */
export const STALL_LOG_EVERY_MS = 60_000;
const TICK_MS = 100;
/** The log says how long a job kept the thread from this on. */
const NAMED_MS = 10;

/** Jobs running now, by label, with how many of each (two overlapping polls of one kind count twice). */
const active = new Map<string, number>();
/** Labels seen since the last tick, finished or not: a synchronous job that stalled the loop is over by the tick. */
const seen = new Set<string>();
/**
 * How long each label took since the last tick: a pass goes through many jobs in one stall, and only this tells which.
 * Of an async job that goes on past the tick it is the part before its first wait, so one that shows no time may still
 * be the cause.
 */
const took = new Map<string, number>();
/** Counts the ticks, so that a job knows whether it began since the last one. */
let ticks = 0;
/** The clock of the monitor that runs, so that a test's own is used throughout. */
let clock = (): number => performance.now();

const begin = (label: string) => {
  active.set(label, (active.get(label) ?? 0) + 1);
  seen.add(label);
};
const end = (label: string) => {
  const n = (active.get(label) ?? 1) - 1;
  if (n > 0) active.set(label, n);
  else active.delete(label);
};

/**
 * Runs `fn` as the job `label`: a stall while it runs (until its promise settles, for an async one) names it. Cheap
 * enough to wrap every poll and request.
 */
export function track<T>(label: string, fn: () => T): T {
  begin(label);
  const from = clock();
  const began = ticks;
  let counted = 0;
  const count = () => {
    const ms = clock() - from;
    took.set(label, (took.get(label) ?? 0) + ms - counted);
    counted = ms;
  };
  let result: T;
  try {
    result = fn();
  } catch (error) {
    end(label);
    throw error;
  } finally {
    count();
  }
  if (result instanceof Promise) {
    const settled = () => {
      if (ticks === began) count();
      end(label);
    };
    // Beside the job's own promise, which the caller gets: naming a job must not change when its caller goes on.
    void result.then(settled, settled);
    return result;
  }
  end(label);
  return result;
}

/**
 * `track` for synchronous work there is far too much of to list each time: named only once it kept the thread for
 * `NAMED_MS`.
 */
export function trackSlow<T>(label: string, fn: () => T): T {
  const from = clock();
  try {
    return fn();
  } finally {
    const ms = clock() - from;
    if (ms >= NAMED_MS) {
      seen.add(label);
      took.set(label, (took.get(label) ?? 0) + ms);
    }
  }
}

/** Labels of the jobs running now, for tests. */
export const activeJobs = (): string[] => [...active.keys()];

export interface LoopMonitor {
  start(): void;
  stop(): void;
}

export interface LoopMonitorOptions {
  log: Pick<Console, "warn">;
  now?: () => number;
  stallMs?: number;
  logEveryMs?: number;
}

/**
 * The monitor running in this process. Cortex starts its runner as a second server in its process; one monitor covers
 * both, since they share the thread (and the job labels), and so it does for a server's boards.
 */
let running: LoopMonitor | null = null;
/** Started while another ran, which the first of them takes over from: a board can be archived while the rest run. */
const waiting = new Set<LoopMonitor>();

/** Always on while the server runs; its timer is unref'd so it never keeps the process alive. */
export function createLoopMonitor(options: LoopMonitorOptions): LoopMonitor {
  const now = options.now ?? (() => performance.now());
  const stallMs = options.stallMs ?? STALL_MS;
  const logEveryMs = options.logEveryMs ?? STALL_LOG_EVERY_MS;
  let timer: NodeJS.Timeout | null = null;
  let histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
  let last = 0;
  let loggedAt = -Infinity;
  // Stalls since the last line that weren't logged on their own.
  let quiet = 0;

  const tick = () => {
    const at = now();
    const stall = at - last - TICK_MS;
    last = at;
    const labels = [...new Set([...seen, ...active.keys()])]
      .map((label) => ({ label, ms: Math.round(took.get(label) ?? 0) }))
      .sort((a, b) => b.ms - a.ms || a.label.localeCompare(b.label))
      .map(({ label, ms }) => (ms >= NAMED_MS ? `${label} (${ms} ms)` : label));
    seen.clear();
    took.clear();
    ticks += 1;
    if (stall < stallMs) return;
    if (at - loggedAt < logEveryMs) {
      quiet += 1;
      return;
    }
    loggedAt = at;
    const jobs = labels.length > 0 ? `while running: ${labels.join(", ")}` : "with no tracked job running";
    // The histogram covers every delay since the last line, this one and those too soon to log included.
    const longest = histogram ? `, the longest ${Math.round(histogram.max / 1e6)} ms` : "";
    const before = quiet > 0 ? `; ${quiet} more stall${quiet === 1 ? "" : "s"} since the last line${longest}` : "";
    histogram?.reset();
    quiet = 0;
    options.log.warn(`[loop] the event loop was blocked for ${Math.round(stall)} ms ${jobs}${before}`);
  };

  const monitor: LoopMonitor = {
    start() {
      if (timer) return;
      if (running) {
        waiting.add(monitor);
        return;
      }
      running = monitor;
      clock = now;
      last = now();
      histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
      timer = setInterval(tick, TICK_MS);
      timer.unref();
    },
    stop() {
      waiting.delete(monitor);
      if (timer) clearInterval(timer);
      timer = null;
      histogram?.disable();
      histogram = null;
      if (running !== monitor) return;
      running = null;
      const [next] = waiting;
      if (next) {
        waiting.delete(next);
        next.start();
      }
    },
  };
  return monitor;
}

/** Path segments that are ids: a uuid, a number, a machine's task number (`E7`) or a long hex id. */
const ID_SEGMENT = /^(?:[0-9a-f]{8}-[0-9a-f-]{27,}|(?:#|%23)?[A-Z]?\d+|[0-9a-f]{24,})$/i;

/**
 * The job label of a request (`GET /api/tasks/:id`), with ids folded so the line names the route; null for anything
 * outside the API, MCP and machine routes. Null too for what waits for news, the `/events` stream and the board's long
 * polls of a machine's log and of a job there: they would be "running" during every stall.
 */
export function requestLabel(method: string, path: string): string | null {
  if (!/^\/(?:api|mcp|machine|fleet)(?:\/|$)/.test(path) || path === FLEET_CHANGES_PATH) return null;
  if (method === "GET" && path.startsWith(`${FLEET_JOBS_PATH}/`)) return null;
  const route = path
    .split("/")
    .map((part) => (ID_SEGMENT.test(part) ? ":id" : part))
    .join("/");
  return `${method} ${route}`;
}
