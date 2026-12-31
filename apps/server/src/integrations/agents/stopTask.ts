import {
  AGENT_HARNESSES,
  isRunningSession,
  taskLabel,
  type AgentSessionRef,
  type SessionLink,
  type StoppedWork,
  type T3ThreadRef,
  type TaskLink,
} from "@repo/contracts";
import { ownFolder, type FolderLooks } from "../../fleet/runner/folderLooks.ts";
import { isInside } from "../../sail/worktrees.ts";
import { RunAbandonedError, type Runner } from "../../sail/types.ts";
import type { Services } from "../../services/types.ts";
import type { AgentSessionsIntegration } from "./agentSessions.ts";
import type { MachineJobs } from "../../fleet/runner/jobs.ts";
import type { T3Integration, ThreadLink } from "../t3/t3.ts";
import { logInfo, messageOf, type Logger } from "../util.ts";

// Stopping what works on a task on this computer (docs/features/fleet.md#stopping-a-running-task): Sail's headless
// runs, the board's commands and scripts, threads in this computer's T3 Code, and CLI sessions in the worktrees made
// for them. The agent is ended, its work stays where it is.

/** How long a stopped run gets to end (its processes are killed first) before it is told of as left. */
const SETTLE_MS = 15_000;

export interface TaskStopper {
  /** `inner`, with each task's runs stoppable. Every run on this computer goes through it. */
  runner(inner: Runner): Runner;
  /**
   * `inner`, with each task's commands or scripts stoppable: those a custom automation runs on this computer. One a
   * board asked its machine for is a job there, which is stopped as one.
   */
  command<R extends { taskId?: string | null; signal?: AbortSignal }, T>(
    what: "command" | "script",
    inner: (request: R) => Promise<T>,
  ): (request: R) => Promise<T>;
  /**
   * Does `work` for a task so that `stop` ends it through its signal: what a job does before its run's agent starts
   * (readying the task's branch, installing a skill), which `runner` doesn't see yet.
   */
  guard<T>(taskId: string, name: string, work: (signal: AbortSignal) => Promise<T>, fence?: number): Promise<T>;
  /**
   * How many times the task was stopped here (a give-up stops it too). A run compares it right before its agent starts
   * with what it was when the run arrived, so a stop between the two ends it (fleet.md#the-dispatch-fence).
   */
  stops(taskId: string): number;
  /**
   * Stops what works on the task here. Never throws: what it couldn't stop is in `left`, as a short phrase each. `links`
   * are the task's for one this machine has no copy of (ADR 0042), as Cortex sent them. `fence`: the task's fence count
   * at Cortex's stop or loss, below which nothing sent for the task starts here from now on (fleet.md#the-dispatch-fence),
   * and below which what goes is ended: work sent at it or later is a newer placement's, which this leaves alone, and
   * then only the links it was given are stopped, not those Cortex has now.
   */
  stop(taskId: string, reason: string, links?: readonly TaskLink[], fence?: number): Promise<StoppedWork>;
}

/** A machine job that stopped, as the user is told it. An operation that carries a task is its board review. */
const JOB_NAMES: Record<string, string> = {
  run: "a run",
  "project-run": "a run",
  shell: "a command",
  "project-shell": "a command",
  script: "a script",
  "project-script": "a script",
  operation: "a review",
};

export function createTaskStopper(deps: {
  services: () => Pick<Services, "tasks" | "workingCopies" | "holds">;
  jobs: Pick<MachineJobs, "stopFor" | "sentSince">;
  t3: Pick<T3Integration, "interruptThread">;
  /** Whether a thread is in this computer's T3 Code, which alone can stop it. */
  ownThread: (link: ThreadLink) => boolean;
  sessions: () => Pick<AgentSessionsIntegration, "end">;
  /**
   * The task's links as the Cortex this machine works for has them now (ADR 0042), or null where there is none or it
   * can't be reached: a thread started here during a run is linked there only after the task was sent.
   */
  currentLinks?: (taskId: string) => Promise<readonly TaskLink[] | null>;
  /** This server's instance id: a session that names another machine ran there. */
  instanceId: string;
  /** Where this computer makes worktrees for agents. A session anywhere else may be the user's own. */
  worktreesDir: string;
  settleMs?: number;
  /** How a session's folder is looked up, which may be a project's; the runner's own way unless a test sets it. */
  looks?: FolderLooks;
  log?: Logger;
}): TaskStopper {
  const log = deps.log ?? console;
  interface Going {
    name: string;
    controller: AbortController;
    done: Promise<void>;
    /**
     * The sessions and threads a carried run said it started, as links: Cortex links them only once it reads the run's
     * update or the machine's link call, which may come after a stop asks it.
     */
    reported: TaskLink[];
    /** The fence count Cortex sent it under; none for work of this machine's own or from before the counts. */
    fence: number | undefined;
  }
  const going = new Map<string, Set<Going>>();
  /** Whether `work` came before a stop or loss at `fence`: always, for a stop with no count or work with none. */
  const before = (work: number | null | undefined, fence: number | undefined): boolean =>
    fence === undefined || work === undefined || work === null || work < fence;
  const stopCounts = new Map<string, number>();

  const linksOf = (taskId: string): TaskLink[] => {
    try {
      return deps.services().tasks.summary(taskId).links;
    } catch {
      return [];
    }
  };

  /** One session or thread, however it came: Cortex's link of it and a run's report of it are the same one. */
  const keyOf = (link: TaskLink): string =>
    link.kind === "t3_thread"
      ? `thread:${link.ref.threadId}`
      : link.kind === "agent_session"
        ? `session:${link.ref.sessionId}`
        : `link:${link.id}`;

  /**
   * The links to stop: `given`, which Cortex sent with the stop, else this machine's copy's; with those Cortex has now
   * when nothing was given or runs were going (one may have linked a thread since), and those the runs reported here.
   */
  const linksNow = async (
    taskId: string,
    given: readonly TaskLink[] | undefined,
    reported: readonly TaskLink[],
    runsWent: boolean,
    newer = false,
  ): Promise<TaskLink[]> => {
    const base = given ? [...given] : linksOf(taskId);
    const ask = deps.currentLinks && !newer && (!given || runsWent);
    const current = ask ? ((await deps.currentLinks!(taskId).catch(() => null)) ?? []) : [];
    const out: TaskLink[] = [];
    const seen = new Set<string>();
    // Cortex's own links first: they carry the status a reported one has yet to get.
    for (const link of [...base, ...current, ...reported]) {
      if (seen.has(keyOf(link))) continue;
      seen.add(keyOf(link));
      out.push(link);
    }
    return out;
  };

  const reportedLink = (
    taskId: string,
    of: { kind: "t3_thread"; ref: T3ThreadRef } | { kind: "agent_session"; ref: AgentSessionRef },
  ): TaskLink => {
    const id = `reported:${of.kind === "t3_thread" ? of.ref.threadId : of.ref.sessionId}`;
    const base = { id, taskId, url: "", label: null, syncedAt: null };
    const createdAt = new Date().toISOString();
    return of.kind === "t3_thread"
      ? { ...base, createdAt, kind: "t3_thread", ref: of.ref, snapshot: null }
      : { ...base, createdAt, kind: "agent_session", ref: of.ref, snapshot: null };
  };

  const stopThreads = async (links: readonly TaskLink[], reason: string, out: StoppedWork): Promise<void> => {
    for (const link of links) {
      if (link.kind !== "t3_thread" || !deps.ownThread(link)) continue;
      const name = `the T3 Code thread "${link.snapshot?.title ?? link.ref.threadId}"`;
      try {
        if (await deps.t3.interruptThread(link, reason)) out.stopped.push(name);
      } catch (error) {
        // One that wasn't working when last read has nothing to stop, whatever T3 Code says now. An idle with no read
        // behind it was at work as the task left (holds.ts forgetMachineSessions).
        const status = link.syncedAt === null ? undefined : link.snapshot?.status;
        if (status === "done" || status === "idle" || status === "failed") continue;
        out.left.push(`${name} (${messageOf(error)})`);
      }
    }
  };

  const stopSessions = async (links: readonly TaskLink[], out: StoppedWork): Promise<void> => {
    const here = links.filter(
      (link): link is SessionLink =>
        link.kind === "agent_session" && (!link.ref.machine || link.ref.machine.id === deps.instanceId),
    );
    // One in the project's own checkout may be on a drive that doesn't answer: a stop doesn't wait for that.
    const worktrees = ownFolder(deps.worktreesDir, deps.looks);
    await worktrees.look(here.map((link) => link.ref.cwd));
    for (const link of here) {
      const name = `the ${AGENT_HARNESSES[link.ref.harness].label} session in ${link.ref.cwd}`;
      try {
        if (worktrees.unsure(link.ref.cwd)) {
          if (isRunningSession(link.snapshot?.status)) out.left.push(`${name} (its folder doesn't answer)`);
          continue;
        }
        if (!isInside(worktrees.real(link.ref.cwd), worktrees.root)) {
          if (isRunningSession(link.snapshot?.status))
            out.left.push(`${name} (it isn't in a worktree made for the task)`);
          continue;
        }
        const ended = await deps.sessions().end(link);
        if (ended === "stopped") out.stopped.push(name);
        else if (ended === "still_running") out.left.push(`${name} (it wouldn't end)`);
        else if (ended === "in_app" && link.snapshot?.status === "busy") out.left.push(`${name} (an app runs it)`);
      } catch (error) {
        out.left.push(`${name} (${messageOf(error)})`);
      }
    }
  };

  /** Does something for a task so that `stop` can end it, through the signal it is given. */
  const stoppable = async <T>(
    taskId: string,
    name: string,
    work: (signal: AbortSignal, mine: Going) => Promise<T>,
    fence?: number,
  ): Promise<T> => {
    const controller = new AbortController();
    const { signal } = controller;
    let finished!: () => void;
    const mine: Going = {
      name,
      controller,
      done: new Promise<void>((resolve) => (finished = resolve)),
      reported: [],
      fence,
    };
    const all = going.get(taskId) ?? new Set();
    going.set(taskId, all.add(mine));
    try {
      const result = await work(signal, mine);
      if (signal.aborted) throw signal.reason;
      return result;
    } catch (error) {
      // However it ended, it was stopped.
      throw signal.aborted ? signal.reason : error;
    } finally {
      all.delete(mine);
      if (all.size === 0) going.delete(taskId);
      finished();
    }
  };
  const withSignal = (given: AbortSignal | undefined, signal: AbortSignal): AbortSignal =>
    given ? AbortSignal.any([given, signal]) : signal;

  return {
    runner: (inner) => ({
      async start(request, update) {
        // A task Cortex sent with the run has no copy here, and the run none of its own (ADR 0042).
        const taskId = request.carriedTask?.id ?? request.run.taskId;
        if (!taskId) return inner.start(request, update);
        return stoppable(
          taskId,
          request.label ?? request.run.automation,
          async (signal, mine) => {
            const { onSession, onThread } = request;
            try {
              return await inner.start(
                {
                  ...request,
                  signal: withSignal(request.signal, signal),
                  stillWanted: () => !signal.aborted && (request.stillWanted?.() ?? true),
                  ...(onSession && {
                    onSession: (ref: AgentSessionRef) => {
                      mine.reported.push(reportedLink(taskId, { kind: "agent_session", ref }));
                      onSession(ref);
                    },
                  }),
                  ...(onThread && {
                    onThread: (ref: T3ThreadRef) => {
                      mine.reported.push(reportedLink(taskId, { kind: "t3_thread", ref }));
                      onThread(ref);
                    },
                  }),
                },
                update,
              );
            } finally {
              // What it started while it was being stopped, after the stop looked: however the run ended. One Cortex
              // sent says what it started, and Cortex's links may be a newer placement's by now.
              if (signal.aborted) {
                const links =
                  mine.fence === undefined
                    ? await linksNow(taskId, undefined, mine.reported, true)
                    : await linksNow(taskId, [], mine.reported, false);
                const out: StoppedWork = { stopped: [], left: [] };
                await stopThreads(links, messageOf(signal.reason), out);
                await stopSessions(links, out);
              }
            }
          },
          request.fence,
        );
      },
    }),

    command: (what, inner) => async (request) => {
      const { taskId } = request;
      if (!taskId) return inner(request);
      return stoppable(taskId, `a ${what}`, (signal) =>
        inner({ ...request, signal: withSignal(request.signal, signal) }),
      );
    },

    guard: (taskId, name, work, fence) => stoppable(taskId, name, (signal) => work(signal), fence),

    stops: (taskId) => stopCounts.get(taskId) ?? 0,

    async stop(taskId, reason, links, fence) {
      // First: a run Cortex sent before the stop, still on its way here or readying, is refused from now on.
      if (fence !== undefined) deps.services().holds.revoke(taskId, fence);
      stopCounts.set(taskId, (stopCounts.get(taskId) ?? 0) + 1);
      const out: StoppedWork = { stopped: [], left: [] };
      const all = [...(going.get(taskId) ?? [])];
      // Only what came before the stop or loss: a newer placement's work, sent at its count or later, goes on.
      const runs = all.filter((run) => before(run.fence, fence));
      const newer = fence !== undefined && (all.length > runs.length || deps.jobs.sentSince(taskId, fence).length > 0);
      for (const run of runs) run.controller.abort(new RunAbandonedError(reason));
      for (const kind of deps.jobs.stopFor(taskId, reason, fence)) out.stopped.push(JOB_NAMES[kind] ?? "a job");
      const settled = new Promise<"late">((resolve) => {
        setTimeout(() => resolve("late"), deps.settleMs ?? SETTLE_MS).unref();
      });
      await Promise.all(
        runs.map(async (run) => {
          const late = (await Promise.race([run.done, settled])) === "late";
          (late ? out.left : out.stopped).push(late ? `${run.name} (it is still ending)` : run.name);
        }),
      );
      // After the runs: what they started is reported here, and may be linked on Cortex by now, unless Cortex's links
      // are a newer placement's.
      const toStop = await linksNow(
        taskId,
        links,
        runs.flatMap((run) => run.reported),
        runs.length > 0,
        newer,
      );
      await stopThreads(toStop, reason, out);
      await stopSessions(toStop, out);
      const { tasks } = deps.services();
      let label = taskId;
      try {
        label = taskLabel(tasks.summary(taskId));
      } catch {
        // Deleted meanwhile.
      }
      logInfo(
        log,
        "fleet",
        `stopped ${label} (${reason}): ${out.stopped.join(", ") || "nothing was going"}${out.left.length > 0 ? `; left: ${out.left.join(", ")}` : ""}`,
      );
      return out;
    },
  };
}
