import { createHash } from "node:crypto";
import {
  AgentSessionRef,
  ApiErrorBody,
  CarriedThread,
  T3ThreadRef,
  type CarriedTask,
  type TaskLink,
  MACHINE_ATTACHMENT_FILENAME_HEADER,
  FLEET_JOBS_PATH,
  FLEET_SESSIONS_PATH,
  FLEET_DETACHED_SESSIONS_PATH,
  MachineSessionOpened,
  MachineSessionOptions,
  type MachineDetachedSessionRequest,
  FLEET_SETTINGS_PATH,
  FLEET_T3_PATH,
  FLEET_TRANSCRIPT_PATH,
  MACHINE_OPERATION_KIND,
  MAX_OPERATION_TIMEOUT_MS,
  MachineJobState,
  MachineSessionResult,
  TaskCodeState,
  type CodeStateRequest,
  attachmentExtension,
  attachmentNamesIn,
  fleetAttachmentPath,
  fleetJobPath,
  fleetTaskCodePath,
  type MachineCapability,
  type MachineJobKind,
  type MachineJobRequest,
  type MachineOperationRequest,
  type MachineOperationSpec,
  type MachineOperationTarget,
  type MachineProjectJobKind,
  type MachineProjectJobRequest,
  type MachineSessionRequest,
  type MachineT3Request,
  type ProviderId,
  type TaskSummary,
  taskLabel,
} from "@repo/contracts";
import type { z } from "zod";
import { effectiveRunner, readRunnerOptions } from "../../sail/runnerOptions.ts";
import type { Runner, RunnerRequest, RunnerResult, RunPatch } from "../../sail/types.ts";
import { defaultBranchOf } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { InterpreterMissingError, type ScriptRequest, type ScriptResult } from "../scriptRunner.ts";
import type { TranscriptRead } from "../sessionTranscript.ts";
import type { CarriedThreadLaunch, TaskThreadLaunch } from "../t3.ts";
import type { SentWork, ShellRequest, ShellResult } from "../shellCommand.ts";
import { taskBranches } from "../taskBranches.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";
import type { FleetIntegration } from "./index.ts";
import { reviveJobError } from "./jobs.ts";
import { providersInUse } from "./providersInUse.ts";
import { carriedTask, copiedProject } from "./repositoryOf.ts";
import { machineSettingsOf, SESSION_UPDATE, THREAD_UPDATE } from "./runnerWork.ts";
import { catchUp, createSilence, type CatchUpDeps } from "./silence.ts";

// A board's side of work on a connected machine (docs/features/fleet.md#work-on-the-machine): a run, a
// command or a script for a task a machine holds is sent there as a job and read until it ends. Also what the
// machine needs from the board first: its settings, and the task's pasted images.

/** How long one read of a job is held open while it has nothing new. */
const JOB_WAIT_MS = 8_000;
const JOB_MARGIN_MS = 10_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;
/**
 * How long the board keeps asking a machine that stopped answering before it fails the run, in the board's awake time
 * since the machine's last answer (silence.ts). The run's own timeout is the machine's to keep: it stops the agent
 * there.
 */
const RUN_GRACE_MS = 15 * 60_000;
const COMMAND_GRACE_MS = 5 * 60_000;

type MachineJob = MachineJobRequest | MachineOperationRequest | MachineProjectJobRequest;

/** How long Orchestrate's machine_status waits for the machine's answer: git on a few branches, never a fetch. */
const CODE_STATE_TIMEOUT_MS = 30_000;

/**
 * What the machine a task runs on has of its code (Orchestrate's machine_status), or why that couldn't be read: none
 * of these is an error, since the run only reports them.
 */
export type MachineCodeState =
  | { kind: "no-machine" }
  | { kind: "offline"; machine: { id: string; name: string }; lastSeenAt: string | null }
  | { kind: "unanswered"; machine: { id: string; name: string }; error: string }
  | { kind: "answered"; machine: { id: string; name: string }; state: TaskCodeState };

/** A machine stayed silent past a job's grace period. */
class MachineUnreachableError extends Error {}

export interface RemoteWork {
  /** The machine holding a task, or null when the board holds it. */
  holder(taskId: string | null | undefined): { id: string; name: string } | null;
  /** Whether the machine said it can do `capability`; null until it has answered once. */
  can(machineId: string, capability: MachineCapability): boolean | null;
  /**
   * Has the machine holding the task act in its own T3 Code (`POST /fleet/t3`) and answers what it said; null for a
   * task the board holds. Throws an AppError with the machine's own sentence when it refuses.
   */
  t3(taskId: string, request: MachineT3Request): Promise<unknown> | null;
  /**
   * The launch dialog's T3 options from a machine for a task it doesn't hold yet (`projectOptions`, ADR 0020): the
   * board hands the task over only once a thread is started from them. Throws an AppError saying so for a machine too
   * old to answer, one that can't be reached, and with the machine's own sentence for a refusal.
   */
  t3Before(
    machine: { id: string; name: string },
    request: Extract<MachineT3Request, { op: "projectOptions" }>,
  ): Promise<unknown>;
  /** Has the machine holding the task make a CLI session's folder and link it; null for a task the board holds. */
  prepareSession(
    taskId: string,
    request: MachineSessionRequest,
  ): Promise<MachineSessionResult & { machine: { id: string; name: string } }> | null;
  /**
   * For a cloud board, from a machine that starts sessions by itself (`detachedSessions`): the launch dialog's options
   * there, by the board's project, also for a task it doesn't hold yet.
   */
  sessionOptions(machine: { id: string; name: string }, projectId: string): Promise<MachineSessionOptions>;
  /** Opens a session the machine holding its task started by itself again: still running, or resumed there. */
  openSession(
    taskId: string,
    linkId: string,
  ): Promise<MachineSessionOpened & { machine: { id: string; name: string } }>;
  /**
   * `local`, except that agent work on a task a machine holds is done on that machine, and a run sent to one
   * (`SailRun.sentTo`) on that one.
   */
  runner(local: Runner): Runner;
  /**
   * Runs a custom automation's command on the machine it names (`sentTo`), or on the one holding its task; null for a
   * task the board holds itself.
   */
  shell(request: ShellRequest): Promise<ShellResult> | null;
  script(request: ScriptRequest): Promise<ScriptResult> | null;
  /**
   * Runs one of the machine's operations, for no task (docs/features/fleet.md#jobs-without-a-task): in the
   * machine user's home, or in its checkout of a project. Checks the machine can and the arguments first, then reads
   * the job to its end and answers its result. Throws an AppError saying so for a machine too old for it, one that
   * hasn't answered yet, a project it has no checkout of, a timeout and a cancel (`opts.signal`).
   */
  taskless<Args extends z.ZodType>(
    machineId: string,
    target: MachineOperationTarget,
    spec: MachineOperationSpec<Args>,
    args: z.input<Args>,
    opts?: TasklessOptions,
  ): Promise<unknown>;
  /** The task as a job to the machine carries it, its project named as the machine finds its folder (ADR 0042). */
  carried(taskId: string, machineId: string): Promise<CarriedTask>;
  /**
   * Asks the machine the task runs on what it has of the task's code (`POST /fleet/tasks/:id/code`): its branches,
   * what of them isn't pushed, the newest commit on each, and worktrees with uncommitted changes. Read only, with a
   * timeout. No machine, one that is offline and one that doesn't answer are results, never thrown.
   */
  codeState(taskId: string): Promise<MachineCodeState>;
  /** Reads a page of the transcript of a session that ran on a connected machine; null when it ran here. */
  transcript(ref: AgentSessionRef, offset: number): Promise<TranscriptRead> | null;
  /**
   * Reads again the job a run sent to a machine (its id is the run's), applying what it recorded from the start, until
   * it ends: after the board restarted, or once a machine that couldn't be reached is again. GET only, since a POST of
   * an id the machine forgot would start a second agent. The machine is asked again while it can't be reached, as for
   * a job in progress: its silence starts from nothing, and doesn't count while its routes come up. Never throws: how
   * the job ended is the answer.
   */
  reattach(machineId: string, runId: string, onUpdate: (patch: RunPatch) => void): Promise<JobEnding>;
  /** Tells a machine the board has a job's outcome, so it may forget it. Never throws. */
  forgetJob(machineId: string, jobId: string): void;
  /** Sends the board's settings to a machine when they differ from what it was last sent, or what it says it has. */
  syncSettings(machineId: string): Promise<void>;
  /**
   * What a machine says, with its log, it has of the board's settings: the revision it last took (null for none), or
   * undefined from a version that doesn't say. One that has another is sent them again.
   */
  observeSettings(machineId: string, revision: string | null | undefined): void;
  /**
   * Copies a task's pasted images to a machine, so the paths in its prompts resolve there. Never throws. `again`
   * sends them whatever was sent before: after a hand-over, since the machine drops a task's images with its copy.
   */
  sendImages(taskId: string, machineId: string, opts?: { again?: boolean }): Promise<void>;
  /**
   * Copies back the images the machine attached to these tasks (in their description, plan or notes) that the board
   * has no file for, so they show here. Not awaited by the log's read; the returned promise ends when every task asked
   * for so far was looked at. Never throws. The first call for a machine also looks at every task it holds.
   */
  fetchImages(machineId: string, taskIds: readonly string[]): Promise<void>;
  /**
   * What the machine can't see of a task's work: its branches in the board's checkout with commits that aren't on
   * origin, as a sentence; null when there are none (or no checkout to look in).
   */
  unpushed(
    taskId: string,
    machineName: string,
    also?: ReadonlyArray<string | null | undefined>,
  ): Promise<string | null>;
}

export interface TasklessOptions {
  /** Less than the operation's own timeout. */
  timeoutMs?: number;
  /** What the operation reports as it goes (a clone's progress). */
  onUpdate?: (patch: Record<string, unknown>) => void;
  /** Cancels the job: the machine kills what it started, and the call throws. */
  signal?: AbortSignal;
}

/** How a job the board re-attached to ended (`RemoteWork.reattach`). */
export type JobEnding =
  | { kind: "done"; result: RunnerResult }
  | { kind: "failed"; error: string }
  /** The machine has no such job and never ran it: it never got the request. */
  | { kind: "never_started" }
  /** The machine has no such job and can't say whether it ran it (a version from before it could). */
  | { kind: "unknown" }
  | { kind: "unreachable"; error: string }
  /** The machine answered, but not with the job's state (a refusal, a body the board can't read): not how it ended. */
  | { kind: "unreadable"; error: string };

export function createRemoteWork(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "request" | "can"> &
    Partial<Pick<FleetIntegration, "check" | "comingUp" | "checkouts">>;
  /** Puts an image's file on disk where it is only in the bucket (a cloud server). */
  bringImage?: (id: string) => Promise<void>;
  runGit: RunGit;
  /** The providers worth checking on a machine, sent with the settings; the board's own by default (providersInUse). */
  providersInUse?: () => ProviderId[];
  /**
   * One round of a machine's log (FleetSync.pump), read through once a run's job ends there before it is judged.
   * Absent, it isn't read first.
   */
  pump?: CatchUpDeps["pump"];
  /**
   * False on Cortex, whose machines keep no copies (ADR 0042): the work of a task they run goes there carrying the task,
   * and the thread or session it starts is linked here.
   */
  copies?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}): RemoteWork {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  const services = () => deps.services();
  /** Per machine, the settings last sent, so they go only when they change. */
  const sentSettings = new Map<string, string>();
  /**
   * Per machine that reports one, the revision of the board's settings it has: what it last said with its log, or
   * what it was sent since. Absent for a machine that doesn't say (an older version).
   */
  const heldSettings = new Map<string, string | null>();
  /**
   * Images a machine has, as `<machine>:<image>`, so the send before each run of one hold skips them. Only good for
   * as long as the machine holds the task: a hand-over sends them all again.
   */
  const sentImages = new Set<string>();

  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const refusal = async (res: Response, machineName: string, what: string): Promise<string> => {
    const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
    if (body.success) return body.data.error.message;
    return res.status === 404
      ? `${machineName} runs a version that can't ${what}; update it first`
      : `${machineName} answered ${res.status}`;
  };

  /** The machine holding a task, or null when the board holds it. */
  const holderOf = (taskId: string | null | undefined): { id: string; name: string } | null => {
    const hold = taskId ? services().holds.get(taskId) : null;
    if (!hold) return null;
    return { id: hold.machineId, name: services().fleet.get(hold.machineId).name };
  };

  /**
   * One request that answers at once, for interactive work a dialog waits on. A machine that can't be reached, or
   * runs a version without `capability`, is a CONFLICT saying so; a refusal carries the machine's own sentence.
   */
  const askNow = async (
    machine: { id: string; name: string },
    capability: MachineCapability,
    what: string,
    path: string,
    body: unknown,
    /** Said when the machine can't be reached, before the error. */
    unreachable = `${machine.name} holds this task and can't be reached`,
  ): Promise<unknown> => {
    if (deps.fleet.can(machine.id, capability) === false) {
      throw new AppError("CONFLICT", `${machine.name} runs a version that can't ${what}; update it first`);
    }
    let res: Response;
    try {
      // Long enough for T3 Code to make a worktree, or git to fetch before one.
      res = await deps.fleet.request(machine.id, path, json("POST", body), { timeoutMs: 90_000 });
    } catch (error) {
      throw new AppError("CONFLICT", `${unreachable}: ${messageOf(error)}`);
    }
    if (!res.ok) {
      const refused = ApiErrorBody.safeParse(
        await res
          .clone()
          .json()
          .catch(() => null),
      );
      throw new AppError(
        refused.success ? refused.data.error.code : "CONFLICT",
        refused.success ? `On ${machine.name}: ${refused.data.error.message}` : await refusal(res, machine.name, what),
        refused.success ? refused.data.error.details : undefined,
      );
    }
    return res.json();
  };

  /**
   * How a job is asked about: one request, tried again while the machine can't be reached until it has been silent
   * for `graceMs` of this board's awake time (silence.ts), which then throws `MachineUnreachableError`. The first
   * failure after an answer has the link check its routes at once: after a suspend an ssh tunnel can keep its port
   * with nothing behind it. An answer that isn't a job's state throws.
   */
  const jobAsker = (machine: { id: string; name: string }, graceMs: number, label: string) => {
    const silence = createSilence({ graceMs, now });
    let delay = RETRY_MIN_MS;
    let checked = false;
    /** Failed tries since the last answer: said on the first, and once it answers again. */
    let failures = 0;
    return async (path: string, init: RequestInit | undefined, timeoutMs: number): Promise<MachineJobState> => {
      for (;;) {
        let res: Response;
        const startedAt = now();
        try {
          res = await deps.fleet.request(machine.id, path, init, { timeoutMs });
        } catch (error) {
          const comingUp = deps.fleet.comingUp?.(machine.id) ?? false;
          failures++;
          if (silence.failed({ startedAt, capMs: timeoutMs, waitMs: delay, comingUp })) {
            logInfo(
              log,
              "fleet",
              `${label} on ${machine.name}: given up after ${failures} failed tries, silent for its grace of ${elapsed(graceMs)}`,
            );
            throw new MachineUnreachableError(
              `${machine.name} couldn't be reached, so what became of this is unknown: ${messageOf(error)}`,
              { cause: error },
            );
          }
          if (failures === 1) {
            logInfo(
              log,
              "fleet",
              `${label} on ${machine.name}: not reached (${messageOf(error)}); asking again, ${elapsed(silence.leftMs())} of its grace left${comingUp ? " (its link still coming up)" : ""}`,
            );
          }
          if (!checked) {
            checked = true;
            await deps.fleet.check?.(machine.id).catch(() => {});
          }
          await sleep(delay);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
          continue;
        }
        delay = RETRY_MIN_MS;
        checked = false;
        silence.answered();
        if (failures > 0) {
          logInfo(log, "fleet", `${label} on ${machine.name}: reached again after ${failures} failed tries`);
          failures = 0;
        }
        if (!res.ok) {
          // With the machine's own code: a refused task-less job is a CONFLICT or VALIDATION the caller can show.
          const refused = ApiErrorBody.safeParse(
            await res
              .clone()
              .json()
              .catch(() => null),
          );
          const message = await refusal(res, machine.name, "run things for a task");
          throw refused.success ? new AppError(refused.data.error.code, message) : new Error(message);
        }
        return MachineJobState.parse(await res.json());
      }
    };
  };

  /** Reads a job from `state` on until it is no longer running, handing on each update once. Answers its last state. */
  const follow = async (
    jobId: string,
    first: MachineJobState,
    ask: ReturnType<typeof jobAsker>,
    onUpdate: (patch: Record<string, unknown>) => void,
  ): Promise<MachineJobState> => {
    let state = first;
    let after = 0;
    for (;;) {
      for (const { seq, patch } of state.updates) {
        if (seq <= after) continue;
        after = seq;
        onUpdate(patch);
      }
      if (state.state !== "running") return state;
      state = await ask(
        `${fleetJobPath(jobId)}?after=${after}&wait=${JOB_WAIT_MS}`,
        undefined,
        JOB_WAIT_MS + JOB_MARGIN_MS,
      );
    }
  };

  /**
   * Takes the agent's session out of a run's updates and links it on the run's task: a machine that doesn't hold the
   * task has no copy of it to link it on. A run read again after a restart says it again, which links nothing new.
   */
  const linkingSession =
    (runId: string, onUpdate: (patch: Record<string, unknown>) => void) => (update: Record<string, unknown>) => {
      const { [SESSION_UPDATE]: said, [THREAD_UPDATE]: started, ...patch } = update;
      if (Object.keys(patch).length > 0) onUpdate(patch);
      const session = said === undefined ? null : AgentSessionRef.safeParse(said).data;
      // The thread the run started in the machine's T3 Code, for a task it carried (ADR 0042).
      const thread = started === undefined ? null : T3ThreadRef.safeParse(started).data;
      if (!session && !thread) return;
      const s = services();
      try {
        const run = s.sail.run(runId);
        if (!run.taskId) return;
        if (session) s.links.add(run.taskId, { agentSession: session, label: run.summary }, "sail");
        if (thread) s.links.add(run.taskId, { t3Thread: thread }, "sail");
      } catch (error) {
        log.warn(`[fleet] couldn't link what run ${runId} started: ${messageOf(error)}`);
      }
    };

  /** A task as it goes to the machine it runs on, with work for it (ADR 0042). */
  const carriedOf = async (machine: { id: string }, taskId: string): Promise<CarriedTask> => {
    const task = services().tasks.summary(taskId);
    return carriedTask(task, services().projects.get(task.projectId), machine.id, deps.runGit);
  };

  /** Links the thread a machine started for a task it carried, as a launch here links its own. */
  const linkCarried = (taskId: string, answer: unknown, actor: string): TaskLink => {
    const { thread, followUp } = CarriedThread.parse(answer);
    return services().links.add(taskId, { t3Thread: thread }, actor, followUp ? { role: "followup" } : {});
  };

  const forgetJob: RemoteWork["forgetJob"] = (machineId, jobId) => {
    void deps.fleet.request(machineId, fleetJobPath(jobId), { method: "DELETE" }).catch(() => {});
  };

  /** How a job is named in the log: its kind, id and task, never its prompt. */
  const jobLabel = (job: MachineJob): string => {
    if (job.kind === MACHINE_OPERATION_KIND && "operation" in job) return `operation ${job.operation} (job ${job.id})`;
    if ("project" in job) return `${job.kind} job ${job.id} in ${job.project.title}`;
    if (!("taskId" in job)) return `job ${job.id}`;
    let task = job.taskId;
    try {
      task = taskLabel(services().tasks.summary(job.taskId));
    } catch {
      // Gone meanwhile: its id says enough.
    }
    return `${job.kind} job ${job.id} for ${task}`;
  };

  /**
   * Starts a job on a machine and reads it to its end. A machine that can't be reached is asked again until it has
   * been silent for `graceMs`: the job goes on there meanwhile, however long it has been going, so a link that drops
   * late in a long run costs nothing. One that restarted has forgotten the job, which fails.
   */
  async function runJob(
    machine: { id: string; name: string },
    job: MachineJob,
    graceMs: number,
    onUpdate: (patch: Record<string, unknown>) => void = () => {},
  ): Promise<unknown> {
    // Said before anything is sent: a runner from before work on a machine would only answer 404.
    if (deps.fleet.can(machine.id, "runs") === false) {
      throw new Error(`${machine.name} runs a version that can't run things for a task; update it first`);
    }
    const label = jobLabel(job);
    const ask = jobAsker(machine, graceMs, label);
    const startedAt = now();
    let state: MachineJobState;
    try {
      const first = await ask(FLEET_JOBS_PATH, json("POST", job), JOB_MARGIN_MS);
      logInfo(log, "fleet", `${label} started on ${machine.name}`);
      state = await follow(job.id, first, ask, onUpdate);
    } catch (error) {
      logInfo(
        log,
        "fleet",
        // Lost only when the machine went silent: a refusal is the machine's own answer.
        `${label} on ${machine.name}: ${error instanceof MachineUnreachableError ? "lost" : "refused or failed"} after ${elapsed(now() - startedAt)}: ${messageOf(error)}`,
      );
      throw error;
    }
    const failure = state.state === "failed" ? `: ${state.error?.message ?? "no reason given"}` : "";
    logInfo(
      log,
      "fleet",
      `${label} on ${machine.name} ended ${state.state} after ${elapsed(now() - startedAt)}${failure}`,
    );
    if (state.state === "unknown") {
      throw new Error(`${machine.name} restarted while this was going, so it was cut short`);
    }
    if (state.state === "cancelled") {
      forgetJob(machine.id, job.id);
      throw new AppError("CONFLICT", `It was cancelled on ${machine.name}`);
    }
    // The board has the outcome: the machine needn't keep it.
    forgetJob(machine.id, job.id);
    if (state.state === "failed") {
      if (state.error?.name === "InterpreterMissingError") {
        throw new InterpreterMissingError(state.error.message.replace(/ not found on PATH$/, ""));
      }
      throw reviveJobError(state.error);
    }
    return state.result;
  }

  const reattach: RemoteWork["reattach"] = async (machineId, runId, onUpdate) => {
    const machine = { id: machineId, name: services().fleet.get(machineId).name };
    const label = `run ${runId}`;
    // Not `can`: right after a start the board hasn't read what the machine can do yet.
    const ask = jobAsker(machine, RUN_GRACE_MS, label);
    logInfo(log, "fleet", `reading ${label} on ${machine.name} again`);
    const ending = await readAgain(machine, runId, ask, onUpdate);
    logInfo(
      log,
      "fleet",
      `${label} on ${machine.name} read again: ${ending.kind}${"error" in ending ? ` (${ending.error})` : ""}`,
    );
    return ending;
  };

  const readAgain = async (
    machine: { id: string; name: string },
    runId: string,
    ask: ReturnType<typeof jobAsker>,
    onUpdate: (patch: Record<string, unknown>) => void,
  ): Promise<JobEnding> => {
    let state: MachineJobState;
    try {
      state = await follow(
        runId,
        await ask(`${fleetJobPath(runId)}?after=0`, undefined, JOB_MARGIN_MS),
        ask,
        linkingSession(runId, onUpdate),
      );
    } catch (error) {
      return error instanceof MachineUnreachableError
        ? { kind: "unreachable", error: error.message }
        : { kind: "unreadable", error: messageOf(error) };
    }
    if (state.state === "done") return { kind: "done", result: (state.result ?? { result: null }) as RunnerResult };
    if (state.state === "failed") return { kind: "failed", error: reviveJobError(state.error).message };
    return state.state === "unknown" && state.started === false ? { kind: "never_started" } : { kind: "unknown" };
  };

  const jobId = (kind: MachineJobKind | MachineProjectJobKind | typeof MACHINE_OPERATION_KIND) =>
    `${kind}-${crypto.randomUUID()}`;

  const taskless: RemoteWork["taskless"] = async (machineId, target, spec, args, opts = {}) => {
    const machine = { id: machineId, name: services().fleet.get(machineId).name };
    const can = deps.fleet.can(machineId, "tasklessJobs");
    if (can !== true) {
      throw new AppError(
        "CONFLICT",
        can === false
          ? `${machine.name} runs a version that can't run jobs without a task; update it first`
          : `${machine.name} hasn't said yet what it can do; try again once it's connected`,
      );
    }
    if (!spec.scopes.includes(target.scope)) {
      throw new AppError(
        "VALIDATION",
        `The operation "${spec.id}" doesn't run ${target.scope === "machine" ? "machine-wide" : "in a project"}`,
      );
    }
    const parsed = spec.args.safeParse(args);
    if (!parsed.success) {
      throw new AppError(
        "VALIDATION",
        `The operation "${spec.id}" can't take those arguments: ${parsed.error.issues[0]?.message}`,
      );
    }
    opts.signal?.throwIfAborted();
    const job: MachineOperationRequest = {
      id: jobId(MACHINE_OPERATION_KIND),
      kind: MACHINE_OPERATION_KIND,
      target,
      operation: spec.id,
      args: parsed.data as Record<string, unknown>,
      timeoutMs: Math.min(opts.timeoutMs ?? spec.timeoutMs, spec.timeoutMs, MAX_OPERATION_TIMEOUT_MS),
    };
    const call = { settled: false };
    /**
     * Asks the machine to stop it until the job has ended: one DELETE can be lost, or reach the machine before the
     * POST does (it then cancels nothing). The read that follows it sees it cancelled.
     */
    const cancel = async () => {
      for (let delay = RETRY_MIN_MS; !call.settled; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
        await deps.fleet.request(machine.id, fleetJobPath(job.id), { method: "DELETE" }).catch(() => {});
        if (!call.settled) await sleep(delay);
      }
    };
    const onAbort = () => void cancel();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await runJob(machine, job, COMMAND_GRACE_MS, opts.onUpdate);
      // Ended before the cancel reached it: the caller asked to stop, so it isn't handed a result it gave up on.
      if (opts.signal?.aborted) throw new AppError("CONFLICT", `It was cancelled on ${machine.name}`);
      return result;
    } catch (error) {
      // However it ended once cancelled (a DELETE sent again can make the machine forget the outcome before it is
      // read, which reads as a restart), the caller is told it was cancelled.
      if (opts.signal?.aborted) throw new AppError("CONFLICT", `It was cancelled on ${machine.name}`);
      throw error;
    } finally {
      call.settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
    }
  };

  const syncSettings: RemoteWork["syncSettings"] = async (machineId) => {
    const settings = machineSettingsOf(services().settings.get());
    // Of what is sent, not of what the machine ends up with: it keeps its own CLI paths and skips what it can't read.
    const revision = createHash("sha256").update(JSON.stringify(settings)).digest("base64url").slice(0, 16);
    // Beside the settings, not in them (no setting holds it), and kept out of the revision: the machine forgets it on a
    // restart and checks every provider until it is sent again, which a change of it or of the version does.
    const configuredProviders = deps.providersInUse?.() ?? providersInUse(services());
    // With the version the machine was last seen on: one that was updated since (or reinstalled) is sent them again,
    // whatever it was sent before.
    const { version, instanceId } = services().fleet.get(machineId);
    const text = `${instanceId}\n${version ?? ""}\n${JSON.stringify(settings)}\n${configuredProviders.join(",")}`;
    // Also when a machine that says what it has has something else: its database was replaced at the same version.
    const lost = heldSettings.has(machineId) && heldSettings.get(machineId) !== revision;
    if (sentSettings.get(machineId) === text && !lost) return;
    const res = await deps.fleet.request(
      machineId,
      FLEET_SETTINGS_PATH,
      json("PUT", { settings, revision, configuredProviders }),
    );
    // A machine from before this (a 404) works by its own settings until it is updated, which changes its version.
    if (res.ok || res.status === 404) {
      const name = services().fleet.get(machineId).name;
      logInfo(
        log,
        "fleet",
        res.ok
          ? `sent ${name} the board's settings (revision ${revision}${lost ? ", as it had lost them" : ""})`
          : `${name} runs a version that takes no settings; it works by its own`,
      );
      sentSettings.set(machineId, text);
      if (heldSettings.has(machineId)) heldSettings.set(machineId, revision);
    }
  };

  const observeSettings: RemoteWork["observeSettings"] = (machineId, revision) => {
    if (revision === undefined) heldSettings.delete(machineId);
    else heldSettings.set(machineId, revision);
  };

  const unpushed: RemoteWork["unpushed"] = async (taskId, machineName, also = []) => {
    try {
      const task = services().tasks.summary(taskId);
      const root = services().projects.get(task.projectId).workspaceRoot;
      if (!root) return null;
      const defaultBranch = await defaultBranchOf(deps.runGit, root).catch(() => null);
      const found = await taskBranches({ task, root, defaultBranch, runGit: deps.runGit });
      const names = new Set([...found.map((b) => b.name), ...also.filter((n): n is string => Boolean(n))]);
      const behind: string[] = [];
      for (const name of names) {
        if (name === defaultBranch || name.startsWith("-")) continue;
        const exists = await deps.runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`], root);
        if (exists.code !== 0) continue;
        // Commits on the branch that no branch of origin has, as this checkout last saw origin.
        const count = await deps.runGit(
          ["rev-list", "--count", `refs/heads/${name}`, "--not", "--remotes=origin"],
          root,
        );
        const n = count.code === 0 ? Number(count.stdout.trim()) : 0;
        if (n > 0) behind.push(`\`${name}\` (${n} commit${n === 1 ? "" : "s"})`);
      }
      if (behind.length === 0) return null;
      return (
        `${behind.join(", ")} ${behind.length === 1 ? "has" : "have"} commits that aren't pushed, so ${machineName} ` +
        `doesn't have them: it works from what is on origin. Push ${behind.length === 1 ? "the branch" : "them"} first.`
      );
    } catch (error) {
      log.warn(`[fleet] couldn't look for unpushed commits: ${messageOf(error)}`);
      return null;
    }
  };

  /**
   * Sends one image to the machine as the task's. The machine stores it under the task, claimed or not here. False
   * for a machine from before images travelled (a 404).
   */
  /** `taskId` null: sent unclaimed, for a machine of Cortex, which has no copy of the task to give it to (ADR 0042). */
  const putImage = async (
    machineId: string,
    taskId: string | null,
    image: { id: string; filename: string; mime: string },
  ): Promise<boolean> => {
    await deps.bringImage?.(image.id);
    const { bytes } = services().attachments.read(image.id);
    const query = new URLSearchParams({ ...(taskId ? { taskId } : {}), filename: image.filename });
    const res = await deps.fleet.request(machineId, `${fleetAttachmentPath(image.id)}?${query.toString()}`, {
      method: "PUT",
      headers: { "content-type": image.mime },
      body: new Uint8Array(bytes),
    });
    if (res.ok) {
      logInfo(
        log,
        "fleet",
        `sent ${services().fleet.get(machineId).name} the image ${image.filename} (${bytes.length} bytes)`,
      );
      sentImages.add(`${machineId}:${image.id}`);
      return true;
    }
    if (res.status !== 404) throw new Error(`the machine answered ${res.status}`);
    return false;
  };

  const sendImages: RemoteWork["sendImages"] = async (taskId, machineId, opts = {}) => {
    const s = services();
    for (const image of s.attachments.forTask(taskId)) {
      if (!opts.again && sentImages.has(`${machineId}:${image.id}`)) continue;
      // One at a time, each on its own: a file that is gone, or a link that dropped, doesn't keep the rest back.
      try {
        await putImage(machineId, taskId, image);
      } catch (error) {
        log.warn(`[fleet] couldn't send the image ${image.filename} of a held task: ${messageOf(error)}`);
      }
    }
  };

  /**
   * Per machine, the tasks whose images are still to be looked at, those to look at again on the next call (the
   * machine couldn't be reached), and the pass looking at them.
   */
  const imageQueues = new Map<string, { tasks: Set<string>; retry: Set<string>; pass: Promise<void> | null }>();
  /** Images a machine said it doesn't have, as `<machine>:<image>`: asked once. */
  const missingImages = new Set<string>();

  /** The images a task's text names that the board has no image for, with the name each is written with. */
  const imagesToFetch = (taskId: string): Array<{ id: string; name: string }> => {
    const s = services();
    let detail;
    try {
      detail = s.tasks.detail(taskId);
    } catch {
      return [];
    }
    const texts = [
      detail.description,
      detail.planContext,
      ...detail.phases.flatMap((phase) => phase.steps.map((step) => step.notes)),
      ...detail.events.flatMap((event) =>
        event.type === "note" && typeof event.payload?.text === "string" ? [event.payload.text] : [],
      ),
    ];
    const names = new Map<string, string>();
    for (const text of texts) for (const [id, name] of attachmentNamesIn(text)) if (!names.has(id)) names.set(id, name);
    return [...names].flatMap(([id, name]) => {
      try {
        s.attachments.get(id);
        return [];
      } catch {
        return [{ id, name }];
      }
    });
  };

  /** Reads one image from the machine and keeps it under the same id. False when it should be asked for again later. */
  const fetchImage = async (machineId: string, taskId: string, { id, name }: { id: string; name: string }) => {
    const key = `${machineId}:${id}`;
    if (missingImages.has(key)) return true;
    let res: Response;
    try {
      res = await deps.fleet.request(
        machineId,
        `${fleetAttachmentPath(id)}?${new URLSearchParams({ taskId }).toString()}`,
      );
    } catch {
      // Not connected, or the link dropped: asked again after the next read of the log.
      return false;
    }
    if (res.status === 404) {
      // The runner's own refusal (given back over a day ago) is for good; any other 404 is a runner without the
      // route, asked again once it says it has it.
      const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
      if (!body.success) return false;
      missingImages.add(key);
      return true;
    }
    if (!res.ok) {
      log.warn(`[fleet] couldn't copy an image back: the machine answered ${res.status}`);
      return false;
    }
    const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const named = res.headers.get(MACHINE_ATTACHMENT_FILENAME_HEADER);
    let filename = "";
    try {
      if (named) filename = decodeURIComponent(named);
    } catch {
      // A name that isn't encoded as it should be: the image is still worth having.
    }
    // A task given back has no rows there, so the file comes as `<id>.<ext>`: the name in the text is the better one.
    if (!filename || filename === `${id}.${attachmentExtension(mime) ?? ""}`) filename = name || filename || "image";
    try {
      services().attachments.adopt({ id, taskId, filename, mime, bytes: new Uint8Array(await res.arrayBuffer()) });
    } catch (error) {
      // Not an image the board would keep (or the task went meanwhile): asking again would get the same.
      missingImages.add(key);
      log.warn(`[fleet] didn't keep an image from a machine: ${messageOf(error)}`);
      return true;
    }
    logInfo(log, "fleet", `copied back the image ${filename} from ${services().fleet.get(machineId).name}`);
    return true;
  };

  const fetchImages: RemoteWork["fetchImages"] = (machineId, taskIds) => {
    let queue = imageQueues.get(machineId);
    if (!queue) {
      // The first look at a machine covers what it attached before the board knew to copy images back.
      const held = services()
        .holds.forMachine(machineId)
        .map((hold) => hold.taskId);
      queue = { tasks: new Set(held), retry: new Set(), pass: null };
      imageQueues.set(machineId, queue);
    }
    for (const taskId of [...queue.retry, ...taskIds]) if (taskId) queue.tasks.add(taskId);
    queue.retry.clear();
    const q = queue;
    const drain = async () => {
      try {
        while (q.tasks.size > 0) {
          const [taskId] = q.tasks;
          q.tasks.delete(taskId!);
          // A runner from before images came back is asked once it says it can; its tasks wait until then.
          if (deps.fleet.can(machineId, "attachmentsBack") === false) {
            q.retry.add(taskId!);
            continue;
          }
          // One at a time: a machine with a slow link isn't asked for many images at once.
          for (const image of imagesToFetch(taskId!)) {
            if (await fetchImage(machineId, taskId!, image)) continue;
            q.retry.add(taskId!);
            break;
          }
        }
      } catch (error) {
        log.warn(`[fleet] couldn't copy images back: ${messageOf(error)}`);
      } finally {
        q.pass = null;
      }
    };
    // Started after it is stored: a pass with nothing to wait on ends at once, and must clear what it stored.
    q.pass ??= Promise.resolve().then(drain);
    return q.pass;
  };

  /**
   * The images pasted into a launch dialog, sent before the launch: they aren't the task's yet (the launch claims
   * them), so `sendImages` wouldn't send them, and the machine uploads them to its T3 Code from its own copies. Every
   * one must arrive, or the launch would fail there with a sentence about an image the user can see.
   */
  const sendLaunchImages = async (machine: { id: string; name: string }, taskId: string, ids: readonly string[]) => {
    if (ids.length === 0) return;
    // Checked here first, so an image that is gone is said as it is on a board.
    for (const id of ids) await deps.bringImage?.(id);
    const images = services().attachments.forLaunch(ids, taskId);
    for (const image of images) {
      let sent: boolean;
      try {
        sent = await putImage(machine.id, deps.copies === false ? null : taskId, image);
      } catch (error) {
        throw new AppError("CONFLICT", `Couldn't send ${image.filename} to ${machine.name}: ${messageOf(error)}`);
      }
      if (!sent) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't take images; update it first, or start without them`,
        );
      }
    }
  };

  /** Sends an agent run for a held task to its machine, recording there what the runner here would. */
  const startThere = async (
    machine: { id: string; name: string },
    task: TaskSummary,
    request: RunnerRequest,
    update: (patch: RunPatch) => void,
  ) => {
    const s = services();
    const configured = readRunnerOptions(request.options, s.sail.engine().agentDefaults);
    // The task's own pick for the run's operation (a T3 Code model, a CLI pick's Runs) over the automation's runner.
    const options = { ...configured, runner: effectiveRunner(configured.runner, task, request.operation) };
    // A machine on this version starts a T3 Code thread in its own T3 Code when it can, and says why when it can't
    // (`createMachineRunner`); an older one runs every job headless.
    const t3There = deps.fleet.can(machine.id, "t3Runs") !== false;
    // A terminal opens only on this computer, where someone sees it: on a machine the run is headless.
    const terminal = options.runner === "terminal";
    const keepRunner = t3There && !terminal;
    const notes = [
      await unpushed(task.id, machine.name, [request.workspace?.branch, request.workspace?.baseRef]),
      terminal
        ? `Ran headless on ${machine.name}: Sail opens a terminal only on this computer, and the task is on ${machine.name}.`
        : options.runner !== "headless" && !t3There
          ? `Ran headless on ${machine.name}: its version runs Sail only headless; update it to use its T3 Code.`
          : null,
    ].filter(Boolean);
    const withNotes = (patch: RunPatch): RunPatch =>
      notes.length > 0 && patch.detail !== undefined
        ? { ...patch, detail: [...notes, patch.detail].filter(Boolean).join("\n") }
        : patch;
    if (notes.length > 0) update({ detail: notes.join("\n") });
    // The run started here, so it named the board's folder: it works in the machine's checkout, as the machine last
    // reported it. The machine says the folder itself once it has the job (runnerWork); one too old to leaves this.
    const reported = deps.fleet.checkouts?.(machine.id)?.find((c) => c.projectId === task.projectId);
    update({ checkoutPath: reported?.path ?? null });
    await syncSettings(machine.id).catch(() => {
      // The job's own request says what is wrong with the machine.
    });
    // Images pasted since the hand-over: the prompt may name them.
    await sendImages(task.id, machine.id);
    const { stillWanted: _stillWanted, ...sent } = request;
    let result: Awaited<ReturnType<Runner["start"]>>;
    try {
      result = (await runJob(
        machine,
        {
          id: request.run.id,
          kind: "run",
          taskId: task.id,
          // The board's own defaults resolved here: the machine has none of the board's Sail settings.
          params: {
            request: {
              ...sent,
              options: { ...request.options, ...options, ...(keepRunner ? {} : { runner: "headless" }) },
            },
          },
        },
        RUN_GRACE_MS,
        (patch) => update(withNotes(patch)),
      )) as typeof result;
    } catch (error) {
      if (error instanceof MachineUnreachableError) {
        // Said as a fact on the run, whatever the action makes of the error: once the machine is back, how the job
        // really ended is read and the run corrected (fleet.md#a-machine-that-couldnt-be-reached).
        markUnreachable(request.run.id, machine.id);
        throw error;
      }
      await caughtUp(machine.id);
      throw error;
    }
    await caughtUp(machine.id);
    return withNotes(result) as typeof result;
  };

  /** The request of a job in one of the board's projects, for no held task. Refuses a machine that can't do one. */
  const projectJob = async (
    machine: { id: string; name: string },
    projectId: string,
    job: { id: string; kind: MachineProjectJobKind; request: unknown },
  ): Promise<MachineProjectJobRequest> => {
    if (deps.fleet.can(machine.id, "projectWork") === false) {
      throw new Error(`${machine.name} runs a version that can't run things without a task it holds; update it first`);
    }
    const project = services().projects.get(projectId);
    return {
      id: job.id,
      kind: job.kind,
      project: await copiedProject(project, machine.id, deps.runGit),
      params: { request: job.request },
    };
  };

  /** Sends an agent run that no machine holds a task for to the machine it was recorded for (ADR 0032). */
  const sendRun = async (
    machine: { id: string; name: string },
    request: RunnerRequest,
    update: (patch: RunPatch) => void,
  ) => {
    const s = services();
    const { run } = request;
    const { stillWanted: _stillWanted, signal: _signal, onSession: _onSession, ...sent } = request;
    if (!run.projectId) throw new Error("A run sent to a machine needs a project");
    const task = run.taskId ? s.tasks.summary(run.taskId) : null;
    // Its agent runs there, so the run counts toward that machine's caps, wherever the task goes later.
    if (task && !run.sentTo) s.sail.ranOn(run.id, machine.id);
    // The server's own defaults resolved here, as for a held task's run. A run with its task picks T3 Code or headless
    // as the task does, its agent reading the task from here (ADR 0042); one without has no thread to show it on.
    const configured = readRunnerOptions(request.options, s.sail.engine().agentDefaults);
    const runner = task ? effectiveRunner(configured.runner, task, request.operation) : "headless";
    // A terminal opens only where someone sees it: on a machine the run is headless.
    const options = {
      ...configured,
      runner: runner === "terminal" ? "headless" : runner,
    };
    const job = await projectJob(machine, run.projectId, {
      id: run.id,
      kind: "project-run",
      request: {
        ...sent,
        options: { ...request.options, ...options },
        ...(task ? { carriedTask: task } : {}),
      },
    });
    if (task) job.taskId = task.id;
    await syncSettings(machine.id).catch(() => {
      // The job's own request says what is wrong with the machine.
    });
    try {
      return (await runJob(machine, job, RUN_GRACE_MS, linkingSession(run.id, update))) as Awaited<
        ReturnType<Runner["start"]>
      >;
    } catch (error) {
      if (error instanceof MachineUnreachableError) markUnreachable(run.id, machine.id);
      throw error;
    }
  };

  /** Records that a run's job was given up on because its machine couldn't be reached. Never throws. */
  const markUnreachable = (runId: string, machineId: string) => {
    try {
      services().sail.markUnreachable(runId, machineId);
    } catch (error) {
      log.warn(`[fleet] couldn't record a run as unreachable: ${messageOf(error)}`);
    }
  };

  /**
   * Once a run's job has ended there, the board reads the machine's log through before the action judges the task:
   * what the agent did (moving the task out of Planned) reaches the board only that way, and the machine logged it
   * before the job ended.
   */
  const caughtUp = async (machineId: string): Promise<void> => {
    if (!deps.pump) return;
    await catchUp(
      {
        pump: deps.pump,
        ...(deps.fleet.comingUp ? { comingUp: deps.fleet.comingUp } : {}),
        now,
        sleep,
        log,
      },
      machineId,
      "a run that ended on a machine",
    );
  };

  /** A command or a script for no held task, on the machine `to` names. */
  const sentCommand = async <T>(
    kind: "shell" | "script",
    to: SentWork,
    request: Omit<ShellRequest | ScriptRequest, "cwd" | "taskId" | "sentTo" | "signal">,
  ): Promise<T> => {
    const machine = { id: to.machineId, name: services().fleet.get(to.machineId).name };
    const projectKind = kind === "shell" ? "project-shell" : "project-script";
    const job = await projectJob(machine, to.projectId, { id: jobId(projectKind), kind: projectKind, request });
    return (await runJob(machine, job, COMMAND_GRACE_MS)) as T;
  };

  const command = <T>(kind: "shell" | "script", request: ShellRequest | ScriptRequest): Promise<T> | null => {
    if (request.sentTo) {
      const { cwd: _folder, taskId: _task, sentTo, signal: _signal, ...rest } = request;
      return sentCommand<T>(kind, sentTo, rest);
    }
    const machine = holderOf(request.taskId);
    if (!machine || !request.taskId) return null;
    // Cortex's machines keep no copy of the task: it runs in their folder for its project (ADR 0042).
    if (deps.copies === false) {
      const { cwd: _folder, taskId, sentTo: _sentTo, signal: _signal, ...rest } = request;
      const projectId = services().tasks.summary(taskId).projectId;
      return sentCommand<T>(kind, { machineId: machine.id, projectId }, rest);
    }
    // The folder is the machine's own checkout, and the task goes as the job's.
    const { cwd: _cwd, taskId, ...rest } = request;
    return runJob(
      machine,
      { id: jobId(kind), kind, taskId, params: { request: rest } },
      COMMAND_GRACE_MS,
    ) as Promise<T>;
  };

  return {
    holder: holderOf,
    can: (machineId, capability) => deps.fleet.can(machineId, capability),

    t3(taskId, request) {
      const machine = holderOf(taskId);
      if (!machine) return null;
      return (async () => {
        if (deps.copies !== false) {
          if (request.op === "start") await sendLaunchImages(machine, taskId, request.input.attachmentIds ?? []);
          return askNow(machine, "t3", "start T3 Code threads", FLEET_T3_PATH, request);
        }
        // Cortex's machines keep no copy (ADR 0042): the task goes with the request, and a thread started is linked here.
        const images = request.op === "start" ? (request.input.attachmentIds ?? []) : [];
        await sendLaunchImages(machine, taskId, images);
        const carried = await carriedOf(machine, taskId);
        const answer = await askNow(machine, "t3", "start T3 Code threads", FLEET_T3_PATH, { ...request, carried });
        if (request.op === "start") {
          const link = linkCarried(taskId, answer, request.actor);
          // The images now belong to the task, as `startThread` gives them. After the link: T3 has its own copy.
          if (images.length) {
            try {
              services().attachments.claimIds(taskId, images);
            } catch (error) {
              log.warn(`[fleet] couldn't give the launch's images to the task: ${messageOf(error)}`);
            }
          }
          return link;
        }
        if (request.op === "launch") {
          const { thread: _thread, followUp: _followUp, url: _url, ...launched } = answer as CarriedThreadLaunch;
          return {
            ...launched,
            link: linkCarried(taskId, answer, request.actor),
          } satisfies TaskThreadLaunch;
        }
        return answer;
      })();
    },

    t3Before: (machine, request) =>
      askNow(
        machine,
        "launchHandOver",
        "start a T3 Code thread for a task it doesn't hold yet",
        FLEET_T3_PATH,
        request,
        `${machine.name} can't be reached`,
      ),

    prepareSession(taskId, request) {
      const machine = holderOf(taskId);
      if (!machine) return null;
      return (async () => {
        const carried = deps.copies === false ? await carriedOf(machine, taskId) : undefined;
        const answer = await askNow(
          machine,
          request.start ? "detachedSessions" : "sessions",
          request.start ? "start a session by itself" : "start sessions",
          FLEET_SESSIONS_PATH,
          carried ? { ...request, carried } : request,
        );
        const result = MachineSessionResult.parse(answer);
        // A machine with no copy of the task answers the session it made, which is linked here (ADR 0042).
        if (!carried || !result.session) return { ...result, machine };
        const link = services().links.add(
          taskId,
          { agentSession: result.session, label: request.label },
          request.actor,
        );
        return { ...result, linkId: link.id, machine };
      })();
    },

    async sessionOptions(machine, projectId) {
      const request: MachineDetachedSessionRequest = { op: "options", projectId };
      const answer = await askNow(
        machine,
        "detachedSessions",
        "start a session by itself",
        FLEET_DETACHED_SESSIONS_PATH,
        request,
        `${machine.name} can't be reached`,
      );
      return MachineSessionOptions.parse(answer);
    },

    async openSession(taskId, linkId) {
      const machine = holderOf(taskId);
      if (!machine) {
        throw new AppError(
          "CONFLICT",
          "No connected machine holds this session's task, so it can't be opened from here",
        );
      }
      const carried = deps.copies === false ? await carriedOf(machine, taskId) : undefined;
      const request: MachineDetachedSessionRequest = {
        op: "open",
        taskId,
        linkId,
        ...(carried ? { carried } : {}),
      };
      const answer = await askNow(
        machine,
        "detachedSessions",
        "open a session by itself",
        FLEET_DETACHED_SESSIONS_PATH,
        request,
      );
      return { ...MachineSessionOpened.parse(answer), machine };
    },

    runner: (local) => ({
      start(request, update = () => {}) {
        if (request.run.sentTo) return sendRun(request.run.sentTo, request, update);
        const machine = holderOf(request.run.taskId);
        // A nudge goes into the task's thread through the board's T3 integration, which reaches a thread in the
        // holding machine's T3 Code through that machine (withMachineThreads).
        if (!machine || request.kind === "nudge") return local.start(request, update);
        // Cortex's machines keep no copy: the run goes with its task (ADR 0042).
        if (deps.copies === false) return sendRun(machine, request, update);
        return startThere(machine, services().tasks.summary(request.run.taskId!), request, update);
      },
    }),

    shell: (request) => command<ShellResult>("shell", request),
    script: (request) => command<ScriptResult>("script", request),

    taskless,
    carried: (taskId, machineId) => carriedOf({ id: machineId }, taskId),

    async codeState(taskId) {
      const machine = holderOf(taskId);
      if (!machine) return { kind: "no-machine" };
      const known = services().fleet.get(machine.id);
      // Counted as disconnected: not asked, so the run isn't held up for a timeout it would get anyway.
      if (known.disconnectedAt !== null) return { kind: "offline", machine, lastSeenAt: known.lastSeenAt };
      try {
        // The worktrees of the task's runs there, which the machine records for no task when it keeps no copy.
        const worktrees = services()
          .sail.runsForTask(taskId, 200)
          .flatMap((run) => (run.sentTo?.id === machine.id && run.worktreePath ? [run.worktreePath] : []));
        const request: CodeStateRequest = { carried: await carriedOf(machine, taskId), worktrees };
        const res = await deps.fleet.request(machine.id, fleetTaskCodePath(taskId), json("POST", request), {
          timeoutMs: CODE_STATE_TIMEOUT_MS,
        });
        if (!res.ok) {
          return { kind: "unanswered", machine, error: await refusal(res, machine.name, "say what it has of a task") };
        }
        return { kind: "answered", machine, state: TaskCodeState.parse(await res.json()) };
      } catch (error) {
        return { kind: "unanswered", machine, error: messageOf(error) };
      }
    },

    transcript(ref, offset) {
      if (!ref.machine) return null;
      const machine = services().fleet.byInstance(ref.machine.id);
      const name = machine?.name ?? ref.machine.name;
      if (!machine) {
        return Promise.reject(
          new AppError(
            "NOT_FOUND",
            `Session ${ref.sessionId} ran on ${name}, which this board is no longer connected to, so its transcript can't be read.`,
          ),
        );
      }
      return (async () => {
        let res: Response;
        try {
          res = await deps.fleet.request(
            machine.id,
            FLEET_TRANSCRIPT_PATH,
            json("POST", { sessionId: ref.sessionId, cwd: ref.cwd, offset }),
          );
        } catch (error) {
          throw new AppError(
            "CONFLICT",
            `Session ${ref.sessionId} ran on ${name}, which can't be reached right now: ${messageOf(error)}`,
          );
        }
        if (!res.ok) {
          throw new AppError(
            res.status === 404 ? "NOT_FOUND" : "CONFLICT",
            await refusal(res, name, "serve transcripts"),
          );
        }
        return (await res.json()) as TranscriptRead;
      })();
    },

    reattach,

    forgetJob,

    syncSettings,

    observeSettings,

    sendImages,
    fetchImages,

    unpushed,
  };
}
