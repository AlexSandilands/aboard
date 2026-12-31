import type { MachineJobError, MachineJobState } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { jobError } from "../shared/work.ts";

// A runner's jobs (docs/features/fleet.md#work-on-the-machine): work its board asked for on a task held
// here, such as a headless run or a custom automation's script. A job runs in the background while the board reads
// its state; it lives in memory, so a runner that restarts has none, and the board fails the run it was waiting on.

/** How long a finished job is kept for a board that hasn't read its outcome yet. */
const KEEP_FINISHED_MS = 6 * 60 * 60_000;

/**
 * How long a job that was cancelled or timed out gets to stop (its processes are killed first) before it is
 * recorded as ended anyway: longer than the grace a killed process gets.
 */
const STOP_GRACE_MS = 10_000;

/** How long a closing runner waits for its stopped operations: less than the desktop app gives it to stop (5 s). */
const CLOSE_GRACE_MS = 2_000;

export type JobUpdate = (patch: Record<string, unknown>) => void;
/** What every job request has: the board's id for it and its kind; a task's job names its task. */
export interface JobRequest {
  id: string;
  kind: string;
  taskId?: string;
  /** The task's fence count Cortex sent it under (fleet.md#the-dispatch-fence): a stop or loss below it is older. */
  fence?: number;
}
/**
 * Does a job's work, reporting what it records as it goes; what it returns is the job's result. `signal` aborts when
 * the job is cancelled or times out: the handler kills what it started and ends.
 */
export type JobHandler<R extends JobRequest = JobRequest> = (
  request: R,
  update: JobUpdate,
  signal: AbortSignal,
) => Promise<unknown>;

export interface JobOptions {
  /** When the job is stopped and fails as timed out. Without it the handler keeps its own time. */
  timeoutMs?: number;
  /** Whether a `cancel` stops it. Task jobs can't be: a board's DELETE of one only forgets it once it has ended. */
  cancellable?: boolean;
  /** It runs an agent, so it counts as one at work here (`agents`). */
  agent?: boolean;
}

/** A job stopped by its timeout. */
export class JobTimeoutError extends Error {
  override name = "JobTimeoutError";
}

export interface MachineJobs {
  /** Starts the job unless one with its id is known, and returns it as it stands. */
  start<R extends JobRequest>(request: R, handler: JobHandler<R>, options?: JobOptions): MachineJobState;
  /** The job as it stands; null for one not in memory here. */
  known(id: string): MachineJobState | null;
  /** Stops a cancellable job that is still running; it ends as `cancelled`. False for any other. */
  cancel(id: string): boolean;
  /** Stops the commands and scripts going for a task (its runs are the runner's to stop); returns their kinds. */
  stopFor(taskId: string, reason: string, below?: number): string[];
  /** The job with its updates after `after`, waiting up to `wait` ms while it is running and has none. */
  read(id: string, after: number, wait: number): Promise<MachineJobState>;
  /** Drops a finished job: the board has its outcome. A running one is kept. */
  forget(id: string): void;
  /** Jobs still going, of the kinds `counts` says (all of them by default). */
  inFlight(counts?: (kind: string) => boolean): number;
  /** The jobs still going that run an agent; a run's isn't one, as its run here is what counts (`workInFlight`). */
  agents(): number;
  /** Whether a job for the task is still going here. */
  runningFor(taskId: string): boolean;
  /**
   * The jobs of the task, going or finished, that Cortex sent at `fence` or later: work of a placement newer than a
   * loss or stop at `fence`, which that leaves alone.
   */
  sentSince(taskId: string, fence: number): string[];
  /**
   * Stops the operations still going and waits for what they started to end (CLOSE_GRACE_MS at most), as the runner
   * closes: nothing of theirs may hold a project's folder after it. A task's jobs are left to their own runs.
   */
  close(): Promise<void>;
}

interface Job {
  id: string;
  kind: string;
  taskId: string | null;
  fence: number | null;
  state: "running" | "done" | "failed" | "cancelled";
  updates: Array<{ seq: number; patch: Record<string, unknown> }>;
  result?: unknown;
  error?: MachineJobError;
  finishedAt: number | null;
  waiters: Set<() => void>;
  controller: AbortController;
  cancellable: boolean;
  agent: boolean;
  /** Settles once its handler has ended, or been given up on after a stop. */
  ended: Promise<void>;
}

/** A job the board cancelled. */
class JobCancelledError extends Error {
  override name = "JobCancelledError";
}

const durationOf = (ms: number): string =>
  ms >= 60_000 && ms % 60_000 === 0
    ? `${ms / 60_000} min`
    : ms >= 1000
      ? `${Number((ms / 1000).toFixed(1))} s`
      : `${ms} ms`;

export function createMachineJobs(deps: { now?: () => number } = {}): MachineJobs {
  const now = deps.now ?? Date.now;
  const jobs = new Map<string, Job>();
  let closed = false;

  const stateOf = (job: Job, after: number): MachineJobState => ({
    id: job.id,
    state: job.state,
    updates: job.updates.filter((u) => u.seq > after),
    ...(job.state === "done" ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  });

  const wake = (job: Job): void => {
    for (const done of job.waiters) done();
  };

  const prune = (): void => {
    for (const [id, job] of jobs) {
      if (job.finishedAt !== null && now() - job.finishedAt > KEEP_FINISHED_MS) jobs.delete(id);
    }
  };

  return {
    start(request, handler, options = {}) {
      prune();
      const known = jobs.get(request.id);
      if (known) return stateOf(known, 0);
      if (closed) throw new AppError("CONFLICT", "This machine's runner is stopping");
      const job: Job = {
        id: request.id,
        kind: request.kind,
        taskId: request.taskId ?? null,
        fence: request.fence ?? null,
        state: "running",
        updates: [],
        finishedAt: null,
        waiters: new Set(),
        controller: new AbortController(),
        cancellable: options.cancellable ?? false,
        agent: options.agent ?? false,
        ended: Promise.resolve(),
      };
      const { signal } = job.controller;
      jobs.set(job.id, job);
      const update: JobUpdate = (patch) => {
        if (job.state !== "running") return;
        job.updates.push({ seq: job.updates.length + 1, patch });
        wake(job);
      };
      const timeout =
        options.timeoutMs === undefined
          ? null
          : setTimeout(() => {
              job.controller.abort(new JobTimeoutError(`It was stopped after ${durationOf(options.timeoutMs!)}`));
            }, options.timeoutMs);
      timeout?.unref();
      /** Settles once the handler has stopped after an abort, or its grace is up: one that ignores it can't hang the job. */
      const stopped = new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          setTimeout(() => reject(signal.reason as Error), STOP_GRACE_MS).unref();
        });
      });
      stopped.catch(() => {});
      job.ended = (async () => {
        try {
          // Awaited first, so the board has its answer before the work begins.
          await Promise.resolve();
          const result = await Promise.race([handler(request, update, signal), stopped]);
          // A handler that returned after an abort was stopped, whatever it answered.
          if (signal.aborted) throw signal.reason;
          job.result = result ?? null;
          job.state = "done";
        } catch (error) {
          const reason: unknown = signal.aborted ? signal.reason : error;
          job.state = reason instanceof JobCancelledError ? "cancelled" : "failed";
          job.error = jobError(reason);
        }
        if (timeout) clearTimeout(timeout);
        job.finishedAt = now();
        wake(job);
      })();
      return stateOf(job, 0);
    },

    known(id) {
      const job = jobs.get(id);
      return job ? stateOf(job, 0) : null;
    },

    async read(id, after, wait) {
      const job = jobs.get(id);
      if (!job) return { id, state: "unknown", updates: [] };
      const nothingNew = () => job.state === "running" && !job.updates.some((u) => u.seq > after);
      if (wait > 0 && nothingNew()) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            job.waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          timer.unref();
          job.waiters.add(done);
        });
      }
      return stateOf(job, after);
    },

    cancel(id) {
      const job = jobs.get(id);
      if (!job || job.state !== "running" || !job.cancellable) return false;
      job.controller.abort(new JobCancelledError("The board cancelled it"));
      return true;
    },

    stopFor(taskId, reason, below) {
      // A run is stopped as one (stopTask.ts), which says what it was. One sent at `below` or later is newer.
      const going = [...jobs.values()].filter(
        (j) =>
          j.state === "running" &&
          j.taskId === taskId &&
          j.kind !== "run" &&
          j.kind !== "project-run" &&
          (below === undefined || j.fence === null || j.fence < below),
      );
      for (const job of going) job.controller.abort(new JobCancelledError(reason));
      return going.map((job) => job.kind);
    },

    forget(id) {
      if (jobs.get(id)?.state !== "running") jobs.delete(id);
    },

    inFlight: (counts = () => true) =>
      [...jobs.values()].filter((job) => job.state === "running" && counts(job.kind)).length,

    agents: () => [...jobs.values()].filter((job) => job.state === "running" && job.agent).length,

    runningFor: (taskId) => [...jobs.values()].some((job) => job.state === "running" && job.taskId === taskId),

    sentSince: (taskId, fence) =>
      [...jobs.values()].filter((j) => j.taskId === taskId && j.fence !== null && j.fence >= fence).map((j) => j.id),

    async close() {
      closed = true;
      const going = [...jobs.values()].filter((job) => job.state === "running" && job.cancellable);
      if (going.length === 0) return;
      for (const job of going) job.controller.abort(new Error("This machine's runner stopped"));
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_GRACE_MS);
      });
      await Promise.race([Promise.all(going.map((job) => job.ended)), grace]);
      clearTimeout(timer);
    },
  };
}
