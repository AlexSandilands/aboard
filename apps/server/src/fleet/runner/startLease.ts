import { performance } from "node:perf_hooks";
import { START_GRANT_MS, StartGrantReply, type StartGrantParams } from "@repo/contracts";
import { RunAbandonedError } from "../../sail/types.ts";
import { messageOf } from "../../integrations/util.ts";
import { CortexUnreachableError, type CortexLink } from "./cortexLink.ts";

// The start lease, the runner's side (ADR 0048, docs/features/fleet.md#the-start-lease): work Cortex sent for a task
// starts only under a grant Cortex gave over the connection that is open now, asked less than START_GRANT_MS before.
// Each step that starts something (a worktree, a process, a thread) checks it, asking again when it is old or gone.

/** A grant this old is asked again before a step that starts something, rather than run out during it. */
const RENEW_AFTER_MS = START_GRANT_MS / 2;
/** How long one ask waits for Cortex's answer. */
const ASK_WITHIN_MS = 30_000;
/** The longest a refusal "for now" (a move waiting for the machine it left) is waited out, all told. */
const WAIT_AT_MOST_MS = 10 * 60_000;
/** How long one such wait lasts at the most, before it asks again. */
const WAIT_STEP_MS = 15_000;

/** A grant as the runner keeps it: when its ask went out on both clocks, and the connection it went over. */
interface Grant {
  epoch: number;
  wall: number;
  mono: number;
}

/** One job's lease. */
export interface StartLease {
  /**
   * Resolves when the job may start what comes next: its grant holds, asked again when it is old or gone. Throws
   * `RunAbandonedError` with why not. Nothing that starts work may be awaited between this and the start.
   */
  check(): Promise<void>;
  /** Throws `RunAbandonedError` unless the grant holds right now; asks nothing. */
  holds(): void;
}

export interface StartLeaseDeps {
  /** The Cortex this store works for; null when it works for none now (then no grant can be had). */
  cortex: () => Pick<CortexLink, "ask" | "epoch"> | null;
  /** Whether a loss or a stop of the task since overtook what was sent at `fence` (`holds.revoked`). */
  revoked: (taskId: string, fence: number) => boolean;
  /** This machine's name, for the refusals. */
  machineName: () => string;
  /** The wall clock and the monotonic one; tests swap them. */
  now?: () => number;
  mono?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  grantMs?: number;
}

/** The job a lease is for: Cortex's id for it, its task and the count it was sent at, and its run's id. */
export interface LeasedJob {
  id: string;
  taskId: string;
  fence: number;
  runId?: string;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Makes the lease of a task's job Cortex sent with its count. Every such job has one, whether or not the store has a
 * Cortex as its handler starts: one forgotten since (the machine was told it was removed, or `connect stop` ran) has
 * nobody to grant it, so it refuses rather than let the job start unchecked.
 */
export function startLeaseFor(deps: StartLeaseDeps, job: LeasedJob, signal?: AbortSignal): StartLease {
  const now = deps.now ?? Date.now;
  const mono = deps.mono ?? (() => performance.now());
  const sleep = deps.sleep ?? defaultSleep;
  const grantMs = deps.grantMs ?? START_GRANT_MS;
  let grant: Grant | null = null;

  const refuse = (why: string): never => {
    throw new RunAbandonedError(why);
  };
  const notRevoked = () => {
    if (deps.revoked(job.taskId, job.fence)) {
      refuse(`its task was taken from ${deps.machineName()} or stopped after this was sent`);
    }
  };
  /**
   * The grant's age on both clocks, each of which must be in [0, grantMs): the wall clock goes on while the computer
   * sleeps, which the monotonic one doesn't see; the monotonic one never goes back, which the wall clock can.
   */
  const age = (g: Grant): number | null => {
    const wall = now() - g.wall;
    const steady = mono() - g.mono;
    if (!(wall >= 0 && wall < grantMs) || !(steady >= 0 && steady < grantMs)) return null;
    return Math.max(wall, steady);
  };
  /** The grant, while it holds: asked over the connection open now, and young enough on both clocks. */
  const current = (): { grant: Grant; age: number } | null => {
    if (!grant) return null;
    const epoch = deps.cortex()?.epoch() ?? null;
    if (epoch === null || epoch !== grant.epoch) return null;
    const old = age(grant);
    return old === null ? null : { grant, age: old };
  };

  const ask = async (): Promise<StartGrantReply> => {
    const cortex = deps.cortex();
    const epoch = cortex?.epoch() ?? null;
    if (!cortex || epoch === null) {
      return refuse(`${deps.machineName()} isn't connected to the board, which has to let each start go ahead`);
    }
    const sent: Grant = { epoch, wall: now(), mono: mono() };
    let reply: StartGrantReply;
    try {
      const params: StartGrantParams = {
        taskId: job.taskId,
        fence: job.fence,
        jobId: job.id,
        ...(job.runId ? { runId: job.runId } : {}),
      };
      reply = StartGrantReply.parse(await cortex.ask("startGrant", params, ASK_WITHIN_MS));
    } catch (error) {
      if (error instanceof CortexUnreachableError) {
        return refuse(`the board couldn't be asked whether it may start (${error.message})`);
      }
      return refuse(`the board didn't let it start: ${messageOf(error)}`);
    }
    // Over the connection it was asked on, from when it was asked: a late answer never stretches it.
    if (reply.granted) grant = sent;
    return reply;
  };

  return {
    holds() {
      if (signal?.aborted) throw signal.reason;
      notRevoked();
      if (!current()) refuse(`its leave from the board to start ran out, or ${deps.machineName()} lost its connection`);
    },

    async check() {
      const waitUntil = now() + WAIT_AT_MOST_MS;
      for (let late = 0; ;) {
        if (signal?.aborted) throw signal.reason;
        notRevoked();
        const held = current();
        if (held && held.age < RENEW_AFTER_MS) return;
        let reply: StartGrantReply;
        try {
          reply = await ask();
        } catch (error) {
          // Not renewed, but the grant it has still holds: it goes on under that one, unless a stop or loss came while
          // it asked (one this machine may have told Cortex it took already), or the job was cancelled meanwhile.
          if (held && current()) {
            if (signal?.aborted) throw signal.reason;
            notRevoked();
            return;
          }
          throw error;
        }
        if (reply.granted) {
          // Kept or stopped while the answer came, or the job cancelled (a stop, its timeout): what it says now counts.
          if (signal?.aborted) throw signal.reason;
          notRevoked();
          if (current()) return;
          // The answer came after the grant it gave had run out, or over a connection gone since: asked again, a few times.
          if (++late >= 3) refuse("the board's leave to start kept coming too late to start under");
          continue;
        }
        const retryAt = reply.retryAt === null ? null : Date.parse(reply.retryAt);
        if (retryAt === null || Number.isNaN(retryAt) || now() >= waitUntil) refuse(reply.refusal);
        // A move to this machine still waiting for the one it left: asked again then, or sooner.
        await sleep(Math.max(250, Math.min(retryAt! - now(), WAIT_STEP_MS, waitUntil - now())), signal);
      }
    },
  };
}
