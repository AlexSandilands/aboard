import { createHash } from "node:crypto";
import {
  AgentHarness,
  AgentSessionRef,
  ApiErrorBody,
  BRAND,
  MachineRunUsage,
  CarriedThread,
  T3ThreadRef,
  type CarriedTask,
  type TaskLink,
  FLEET_JOBS_PATH,
  FLEET_SESSIONS_PATH,
  FLEET_DETACHED_SESSIONS_PATH,
  MachineSessionOpened,
  MachineSessionOptions,
  type MachineDetachedSessionRequest,
  FLEET_SETTINGS_PATH,
  FLEET_T3_PATH,
  T3ModelCatalog,
  FLEET_TRANSCRIPT_PATH,
  keptOnMachine,
  notSharingSessions,
  SessionsNotShared,
  FLEET_PROVIDERS_PATH,
  MachineProviderReport,
  type MachineProvidersRequest,
  MACHINE_OPERATION_KIND,
  MAX_OPERATION_TIMEOUT_MS,
  MachineJobState,
  MachineSessionResult,
  TaskCodeState,
  type CodeStateRequest,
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
  isUnapproved,
  taskLabel,
  skillHarnesses,
  type CarriedSkills,
  FENCE_COUNT_MAX,
  FENCE_LIMIT,
  FenceFloors,
  FLEET_FENCES_PATH,
  userMcpServers,
  isNamedTarget,
  needsUpdateForTarget,
  taskTarget,
  heldForUpdateReason,
  leftBehind,
} from "@repo/contracts";
import type { z } from "zod";
import { effectiveRunner, notingHeadless, readRunnerOptions } from "../../sail/runnerOptions.ts";
import {
  MachineWaitError,
  RunAbandonedError,
  type Runner,
  type RunnerRequest,
  type RunnerResult,
  type RunPatch,
} from "../../sail/types.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { InterpreterMissingError, type ScriptRequest, type ScriptResult } from "../../integrations/scriptRunner.ts";
import type { TranscriptRead, TranscriptRef } from "../../integrations/agents/sessionTranscript.ts";
import type { CarriedThreadLaunch, TaskThreadLaunch } from "../../integrations/t3/t3.ts";
import type { SentWork, ShellRequest, ShellResult } from "../../integrations/shellCommand.ts";
import { usedModel } from "../../integrations/usage/runUsage.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import { providersInUse } from "./providersInUse.ts";
import { readyMcpProviders } from "./userMcp.ts";
import { carriedTask, copiedProject, folderTarget } from "../shared/repositoryOf.ts";
import { machineSettingsOf, reviveJobError, SESSION_UPDATE, THREAD_UPDATE } from "../shared/work.ts";
import { createSilence } from "./silence.ts";

// A board's side of work on a connected machine (docs/features/fleet.md#work-on-the-machine): a run, a
// command or a script for a task a machine holds is sent there as a job and read until it ends. Also what the
// machine needs from the board first: its settings, and the task's pasted images.

/**
 * What each try of the POST that starts a job is asked (fleet.md#the-dispatch-fence). `before` is awaited first: a
 * `RunAbandonedError` or `SettingsRefusedError` ends the start, anything else counts the try as failed and it is tried
 * again. `check` is asked after the machine is checked, as the request is written, and throws a `RunAbandonedError` to
 * send nothing. `signal` ends the wait between tries.
 */
interface SendGate {
  before: () => Promise<void>;
  check: () => void;
  signal?: AbortSignal;
}

/** A machine answered the board's settings with a refusal: nothing is started there on the settings it had before. */
export class SettingsRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsRefusedError";
  }
}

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

/** How long a read of a machine's agent CLIs waits: its limits start each CLI, which can take a while. */
const PROVIDER_REPORT_TIMEOUT_MS = 20_000;

/**
 * What a machine said of its agent CLIs (`POST /fleet/providers`), or why it said nothing: none of these is an error,
 * since Settings and Stats show each machine's state beside its last report.
 */
export type MachineProviderAnswer =
  | { kind: "offline"; lastSeenAt: string | null }
  | { kind: "needsUpdate"; error: string }
  | { kind: "unanswered"; error: string }
  | { kind: "answered"; report: MachineProviderReport };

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
  /**
   * The models of the machine's own T3 Code (`catalog`), for the board's model pickers. Throws an AppError saying so
   * for a machine too old to answer, one that can't be reached, and with the machine's own sentence for a refusal.
   */
  t3Catalog(machine: { id: string; name: string }): Promise<T3ModelCatalog>;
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
  /** Starts a planning thread for several of a project's tasks in the machine's T3 Code (ADR 0064); links nothing. */
  planInT3(
    machine: { id: string; name: string },
    request: Omit<Extract<MachineT3Request, { op: "plan" }>, "project">,
  ): Promise<T3ThreadRef>;
  /** The same as a CLI session, which the machine starts by itself. */
  planInSession(
    machine: { id: string; name: string },
    request: Omit<Extract<MachineDetachedSessionRequest, { op: "plan" }>, "project">,
  ): Promise<MachineSessionResult>;
  /**
   * Opens a session a machine started by itself again: still running, or resumed there. On the machine holding its task,
   * else on the one its link names.
   */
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
   * hasn't answered yet, one that waits for Cortex to update itself (unless `spec.whileUpdating`), a project it has no
   * checkout of, a timeout and a cancel (`opts.signal`).
   */
  taskless<Args extends z.ZodType>(
    machineId: string,
    target: MachineOperationTarget,
    spec: MachineOperationSpec<Args>,
    args: z.input<Args>,
    opts?: TasklessOptions,
  ): Promise<unknown>;
  /** How many of those are going on a machine that are for no task, the ones still on their way to it too. */
  tasklessNow(machineId: string): number;
  /** The task as a job to the machine carries it, its project named as the machine finds its folder (ADR 0042). */
  carried(taskId: string, machineId: string): Promise<CarriedTask>;
  /**
   * Asks the machine the task runs on what it has of the task's code (`POST /fleet/tasks/:id/code`): its branches,
   * what of them isn't pushed, the newest commit on each, and worktrees with uncommitted changes. Read only, with a
   * timeout. No machine, one that is offline and one that doesn't answer are results, never thrown.
   */
  codeState(taskId: string): Promise<MachineCodeState>;
  /**
   * Asks a machine for its agent CLIs, their models and plan limits (`POST /fleet/providers`), with a timeout. One that
   * is offline isn't asked; one too old to say, and one that doesn't answer, are results, never thrown.
   */
  providerReport(machineId: string, request: MachineProvidersRequest): Promise<MachineProviderAnswer>;
  /** Reads a page of the transcript of a session that ran on a connected machine; null when it ran here. */
  transcript(ref: TranscriptRef, offset: number): Promise<TranscriptRead> | null;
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
   * Whether the machine is known to run by the CLI paths set for it now: it took them (or refused a later change, so
   * kept them), nothing has been sent since whose answer is still to come or was lost, and it says no other revision
   * than the one it took them with. What it reads or runs by its CLIs is only theirs while this holds.
   */
  clisCurrent(machineId: string): boolean;
  /**
   * Binds the dispatch fence of work for a task to a machine as it is now, for a caller that builds what it sends
   * before sending it (a review): pass it as `TasklessOptions.bound`.
   */
  bindTask(machineId: string, taskId: string, signal?: AbortSignal): TaskBinding;
  /**
   * What a machine says, with its log, it has of the board's settings: the revision it last took (null for none), or
   * undefined from a version that doesn't say. One that has another is sent them again.
   */
  observeSettings(machineId: string, revision: string | null | undefined): void;
}

export interface TasklessOptions {
  /** Less than the operation's own timeout. */
  timeoutMs?: number;
  /** What the operation reports as it goes (a clone's progress). */
  onUpdate?: (patch: Record<string, unknown>) => void;
  /** Cancels the job: the machine kills what it started, and the call throws. */
  signal?: AbortSignal;
  /**
   * The job's id, for work that must run once however often it is sent: one sent again while the machine still has the
   * job (Cortex restarted while it ran) is read to its end rather than started again. A new id each time otherwise.
   */
  jobId?: string;
  /**
   * The task the operation is for (a review): fenced as a run of the task is (fleet.md#the-dispatch-fence), on every try
   * and on the machine, so a stop or a move of the task while it is on its way sends nothing more.
   */
  taskId?: string;
  /**
   * The task's dispatch fence, bound by the caller (`RemoteWork.bindTask`) before it built what it sends: what changed
   * since (a take-back, a stop, the task's content) ends the job rather than being taken as how it set out.
   */
  bound?: TaskBinding;
}

/** A task's dispatch fence as a start of it set out (`RemoteWork.bindTask`); opaque to callers. */
export interface TaskBinding {
  check: () => void;
  readonly fence: number | null;
  reconcile: (raised: number | null) => void;
  /** Whether the task was stopped since it was bound, by the count it set out with or a catch-up raised it to. */
  stopped: () => boolean;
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
    Partial<
      Pick<FleetIntegration, "agentsChanged" | "check" | "comingUp" | "checkouts" | "machineSharesSessions" | "waitFor">
    >;
  /** Puts an image's file on disk where it is only in the bucket (a cloud server). */
  bringImage?: (id: string) => Promise<void>;
  runGit: RunGit;
  /** The providers worth checking on a machine, sent with the settings; the board's own by default (providersInUse). */
  providersInUse?: () => ProviderId[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Tests: the first wait before a machine that didn't answer is asked again; it doubles from there. */
  retryMs?: number;
  log?: Logger;
}): RemoteWork {
  const log = deps.log ?? console;
  const retryMinMs = deps.retryMs ?? RETRY_MIN_MS;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  /** A wait between tries that a stop ends at once: the try after it is fenced, and goes no further. */
  const pause = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (!signal) return sleep(ms);
    if (signal.aborted) return Promise.resolve();
    let done!: () => void;
    const aborted = new Promise<void>((resolve) => {
      done = resolve;
      signal.addEventListener("abort", done, { once: true });
    });
    return Promise.race([sleep(ms), aborted]).finally(() => signal.removeEventListener("abort", done));
  };
  const services = () => deps.services();
  /** Per machine, the settings last sent, so they go only when they change. */
  const sentSettings = new Map<string, string>();
  /**
   * Per machine that reports one, the revision of the board's settings it has: what it last said with its log, or
   * what it was sent since. Absent for a machine that doesn't say (an older version).
   */
  const heldSettings = new Map<string, string | null>();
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
   * failure after an answer has the link check its routes at once: after a suspend a connection can look open with
   * nothing behind it. An answer that isn't a job's state throws.
   */
  const jobAsker = (machine: { id: string; name: string }, graceMs: number, label: string) => {
    const silence = createSilence({ graceMs, now });
    let delay = retryMinMs;
    let checked = false;
    /** Failed tries since the last answer: said on the first, and once it answers again. */
    let failures = 0;
    return async (
      path: string,
      // A body to build: on each try after the gate caught up, so it carries the count that try was checked against.
      init: RequestInit | (() => RequestInit) | undefined,
      timeoutMs: number,
      gate?: SendGate,
    ): Promise<MachineJobState> => {
      for (;;) {
        let res: Response;
        const startedAt = now();
        try {
          await gate?.before();
          const body = typeof init === "function" ? init() : init;
          res = await deps.fleet.request(machine.id, path, body, { timeoutMs, beforeWrite: gate?.check });
        } catch (error) {
          // The start's own end, never the machine's silence: nothing is tried again.
          if (error instanceof RunAbandonedError || error instanceof SettingsRefusedError) throw error;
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
          await pause(delay, gate?.signal);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
          continue;
        }
        delay = retryMinMs;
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

  /**
   * Why the machine can't be sent work that begins on the task: it has a target branch, and the machine is from before
   * them or hasn't said yet (docs/features/github-prs.md#target-branches). Read at each send, as the target can change
   * and a machine can come back older than it was.
   */
  const targetRefusal = (machine: { id: string; name: string }, taskId: string): string | null => {
    const target = taskTarget(services().tasks.summary(taskId));
    if (!isNamedTarget(target)) return null;
    const knows = deps.fleet.can(machine.id, "targetBranch");
    if (knows === null) return `${machine.name} hasn't said yet what it can do`;
    return knows ? null : needsUpdateForTarget(machine.name, target.branch);
  };

  /** A task as it goes with work that begins there: refused for a machine that would start it from the wrong branch. */
  const carriedToStart = (machine: { id: string; name: string }, taskId: string): Promise<CarriedTask> => {
    const refused = targetRefusal(machine, taskId);
    if (refused) throw new AppError("CONFLICT", refused);
    return carriedOf(machine, taskId);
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
    /** Asked on each try of the POST that starts the job (the dispatch fence). */
    gate?: SendGate,
    /** The machine has it going. */
    onStarted: () => void = () => {},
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
      const first = await ask(FLEET_JOBS_PATH, () => json("POST", job), JOB_MARGIN_MS, gate);
      logInfo(log, "fleet", `${label} started on ${machine.name}`);
      onStarted();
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

  /**
   * Stores the tokens a run's job brought back as the run's usage here: its session's files are on the machine, which
   * reads them in its activity reports, and these give way to that (sessionUsage.replaceFromMachine). Answers the
   * result without them, as a run records nothing of them itself, but with the model they name. Never throws.
   */
  const keepUsage = async (
    runId: string,
    result: RunnerResult,
    said: RunPatch["model"] = null,
  ): Promise<RunnerResult> => {
    const { usage: _sent, ...rest } = result;
    const usage = MachineRunUsage.safeParse(result).data?.usage ?? [];
    let ranOn: string | null = null;
    try {
      const s = services();
      const run = s.sail.run(runId);
      // What the machine said it ran on, as it went; the run's record has it too once that was applied.
      const model = said ?? run.model;
      ranOn = usedModel(model?.model, usage);
      const harness = AgentHarness.safeParse(model?.provider);
      if (harness.success) {
        await s.usage.recordRun({
          harness: harness.data,
          sessionId: result.sessionId ?? run.sessionId,
          runId,
          taskId: run.taskId,
          purpose: run.automation,
          model: model?.model ?? null,
          usage,
          costUsd: result.costUsd ?? null,
          at: new Date(now()).toISOString(),
          // The session's files are on the machine: its activity report, before or after this, is what counts.
          fromMachine: true,
        });
      }
    } catch (error) {
      log.warn(`[fleet] couldn't record the usage of run ${runId}: ${messageOf(error)}`);
    }
    return ranOn ? { ...rest, usedModel: ranOn } : rest;
  };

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
    return ending.kind === "done" ? { kind: "done", result: await keepUsage(runId, ending.result) } : ending;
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

  /** What starts there now would be cut off halfway: it starts nothing until its server has restarted (ADRs 0057, 0058). */
  const notUpdating = (machine: { id: string; name: string }): void => {
    if (services().fleet.heldForUpdate(machine.id)) throw new AppError("CONFLICT", heldForUpdateReason(machine.name));
  };

  /** By machine, the jobs for no task from the moment they were let through, which the machine may not know of yet. */
  const tasklessGoing = new Map<string, number>();

  const taskless: RemoteWork["taskless"] = async (machineId, target, spec, args, opts = {}) => {
    // A task's review was let through, and is counted, where the review began.
    const counted = !opts.taskId;
    if (counted && !spec.whileUpdating) {
      notUpdating({ id: machineId, name: services().fleet.get(machineId).name });
    }
    const add = (n: number) => tasklessGoing.set(machineId, (tasklessGoing.get(machineId) ?? 0) + n);
    if (counted) add(1);
    try {
      return await sendTaskless(machineId, target, spec, args, opts);
    } finally {
      if (counted) add(-1);
    }
  };

  const sendTaskless = async <Args extends z.ZodType>(
    machineId: string,
    target: MachineOperationTarget,
    spec: MachineOperationSpec<Args>,
    args: z.input<Args>,
    opts: TasklessOptions,
  ): Promise<unknown> => {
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
    const taskId = opts.taskId ?? null;
    // Bound by the caller before it built what it sends (a review's task), else here: before anything is awaited.
    const fenced = taskId ? (opts.bound ?? bindTask(machineId, taskId, opts.signal)) : null;
    fenced?.reconcile(await catchUpFirst(machine, taskId, fenced?.fence ?? null));
    fenced?.check();
    const job: MachineOperationRequest = {
      id: opts.jobId ? `${MACHINE_OPERATION_KIND}-${opts.jobId}` : jobId(MACHINE_OPERATION_KIND),
      kind: MACHINE_OPERATION_KIND,
      target,
      operation: spec.id,
      args: parsed.data as Record<string, unknown>,
      timeoutMs: Math.min(opts.timeoutMs ?? spec.timeoutMs, spec.timeoutMs, MAX_OPERATION_TIMEOUT_MS),
      ...(fenced && fenced.fence !== null ? { fence: fenced.fence } : {}),
    };
    const gate: SendGate | undefined = fenced
      ? {
          async before() {
            fenced.check();
            if (taskId) fenced.reconcile(await catchUpWith(machine, taskId, fenced.fence));
            fenced.check();
            if (fenced.fence !== null) job.fence = fenced.fence;
          },
          check: fenced.check,
          ...(opts.signal ? { signal: opts.signal } : {}),
        }
      : undefined;
    const call = { settled: false };
    /** An agent there that no board knows by a task or a run: only the machine's own word counts it. */
    let agentThere = false;
    const onStarted = () => {
      if (!spec.agent) return;
      agentThere = true;
      deps.fleet.agentsChanged?.([machineId]);
    };
    /**
     * Asks the machine to stop it until the job has ended: one DELETE can be lost, or reach the machine before the
     * POST does (it then cancels nothing). The read that follows it sees it cancelled.
     */
    const cancel = async () => {
      for (let delay = retryMinMs; !call.settled; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
        await deps.fleet.request(machine.id, fleetJobPath(job.id), { method: "DELETE" }).catch(() => {});
        if (!call.settled) await sleep(delay);
      }
    };
    const onAbort = () => void cancel();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await runJob(machine, job, COMMAND_GRACE_MS, opts.onUpdate, gate, onStarted);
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
      if (agentThere) deps.fleet.agentsChanged?.([machineId]);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  };

  /** Per machine, the settings PUT under way: one at a time, so an older one can't land after a newer one. */
  const settingsSending = new Map<string, Promise<void>>();

  const syncSettings: RemoteWork["syncSettings"] = (machineId) => {
    const before = settingsSending.get(machineId) ?? Promise.resolve();
    const sending = before.then(() => sendSettingsNow(machineId));
    const settled: Promise<void> = sending
      .catch(() => {})
      .finally(() => {
        if (settingsSending.get(machineId) === settled) settingsSending.delete(machineId);
      });
    settingsSending.set(machineId, settled);
    return sending;
  };

  /** What a machine is sent of the board's settings now, and the text `sentSettings` keeps of a send of them. */
  const settingsNow = (machineId: string) => {
    const settings = machineSettingsOf(services().settings.get());
    // Beside the settings, not in them (no setting holds it), and kept out of the revision: the machine forgets it on a
    // restart and checks every provider until it is sent again, which a change of it or of the version does.
    const configuredProviders = deps.providersInUse?.() ?? providersInUse(services());
    // With the version the machine was last seen on: one that was updated since (or reinstalled) is sent them again,
    // whatever it was sent before.
    const { version, instanceId } = services().fleet.get(machineId);
    // Where its CLIs are on it, as set from here (beside the settings, like the providers in use): absent while none
    // was set, so it keeps its own.
    const cliPaths = services().fleet.cliPaths(machineId);
    // The machine's own Share session history, which it checks before it serves a transcript.
    const shareSessions = services().fleet.sharesSessions(machineId);
    // Whether it offers its agents approve_task.
    const passesOnYes = services().machineTrust.passesOnYes(services().fleet.get(machineId));
    // Of everything sent that the machine keeps and runs by, not of what it ends up with (it keeps its own CLI paths
    // where none is set, and skips what it can't read): one that reports another revision with its log has other
    // settings, CLI paths or switches than these, and is sent them again.
    const revision = createHash("sha256")
      .update(JSON.stringify([settings, cliPaths, shareSessions, passesOnYes]))
      .digest("base64url")
      .slice(0, 16);
    const text = `${instanceId}\n${version ?? ""}\n${revision}\n${configuredProviders.join(",")}`;
    // Also when a machine that says what it has has something else: its database was replaced at the same version.
    const lost = heldSettings.has(machineId) && heldSettings.get(machineId) !== revision;
    return { settings, configuredProviders, cliPaths, shareSessions, passesOnYes, revision, text, lost };
  };

  /**
   * Per machine, the CLI paths it is known to have and the revision it took them with: the one source of that. Cleared
   * before any send that could change them, set again only by an answer that says what it kept.
   */
  const knownClis = new Map<string, { clis: string; revision: string }>();

  const clisCurrent: RemoteWork["clisCurrent"] = (machineId) => {
    // Unset while a send that could change them is on its way. One still queued, or with nothing new, leaves it.
    const known = knownClis.get(machineId);
    if (!known) return false;
    // One that says it has another revision than the one it took them with had its database replaced since.
    if (heldSettings.has(machineId) && heldSettings.get(machineId) !== known.revision) return false;
    return known.clis === JSON.stringify(services().fleet.cliPaths(machineId) ?? null);
  };

  const sendSettingsNow = async (machineId: string): Promise<void> => {
    const toSend = settingsNow(machineId);
    const { settings, configuredProviders, cliPaths, shareSessions, passesOnYes, revision, text, lost } = toSend;
    if (sentSettings.get(machineId) === text && !lost) return;
    // Until it answers, what the machine has is unknown: a PUT whose answer is lost may still have landed, so the next
    // sync sends again whatever these are by then.
    sentSettings.delete(machineId);
    const had = knownClis.get(machineId);
    knownClis.delete(machineId);
    const res = await deps.fleet.request(
      machineId,
      FLEET_SETTINGS_PATH,
      json("PUT", {
        settings,
        revision,
        configuredProviders,
        shareSessions,
        passesOnYes,
        ...(cliPaths ? { cliPaths } : {}),
      }),
    );
    const name = services().fleet.get(machineId).name;
    // Said, not swallowed: a run sent after it would start on the settings the machine had before.
    if (!res.ok && res.status !== 404) {
      // Refused, it kept what it had: known only if that was known before this send.
      if (had) knownClis.set(machineId, had);
      throw new SettingsRefusedError(
        `${name} didn't take the board's settings (${await refusal(res, name, "take the board's settings")})`,
      );
    }
    // A machine from before this (a 404) works by its own settings until it is updated, which changes its version.
    logInfo(
      log,
      "fleet",
      res.ok
        ? `sent ${name} the board's settings (revision ${revision}${lost ? ", as it had lost them" : ""})`
        : `${name} runs a version that takes no settings; it works by its own`,
    );
    sentSettings.set(machineId, text);
    knownClis.set(machineId, { clis: JSON.stringify(cliPaths ?? null), revision });
    if (heldSettings.has(machineId)) heldSettings.set(machineId, revision);
  };

  const observeSettings: RemoteWork["observeSettings"] = (machineId, revision) => {
    if (revision === undefined) heldSettings.delete(machineId);
    else heldSettings.set(machineId, revision);
  };

  /**
   * Sends one image to the machine, unclaimed: it has no copy of the task to give it to (ADR 0042). False for a machine
   * from before images travelled (a 404).
   */
  const putImage = async (
    machineId: string,
    image: { id: string; filename: string; mime: string },
  ): Promise<boolean> => {
    await deps.bringImage?.(image.id);
    const { bytes } = services().attachments.read(image.id);
    const query = new URLSearchParams({ filename: image.filename });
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
      return true;
    }
    if (res.status !== 404) throw new Error(`the machine answered ${res.status}`);
    return false;
  };

  /**
   * The images pasted into a launch dialog, sent before the launch: they aren't the task's yet (the launch claims
   * them), and the machine uploads them to its T3 Code from its own copies. Every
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
        sent = await putImage(machine.id, image);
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

  /**
   * The skill a run names, for the machine to install before the agent starts: nothing for one the board doesn't hold
   * (the machine's own), or a machine from before skill sync. Throws for one that is off: the agent is to use it, and
   * would run without.
   */
  const carriedSkills = (machineId: string, name: string | undefined): { carriedSkills?: CarriedSkills } => {
    const off = name && services().skills.offReason(name);
    if (off) throw new Error(off);
    if (!name || deps.fleet.can(machineId, "skills") === false) return {};
    const skill = services().skills.forRun(name);
    const harnesses = skillHarnesses(services().settings.get());
    return skill && harnesses.length > 0 ? { carriedSkills: { skills: [skill], harnesses } } : {};
  };

  /** Per machine, this process's read of what it refuses below, once it succeeded (`floorsOf`). */
  const floorsRead = new Map<string, Promise<FenceFloors["fences"]>>();
  /** What the machine refuses below, read once per machine by this process, and again after a read that failed. */
  const floorsOf = (machine: { id: string; name: string }): Promise<FenceFloors["fences"]> => {
    let pending = floorsRead.get(machine.id);
    if (!pending) {
      pending = (async () => {
        const res = await deps.fleet.request(machine.id, FLEET_FENCES_PATH);
        // A machine from before the counts refuses nothing by them.
        if (res.status === 404) return [];
        if (!res.ok) throw new Error(await refusal(res, machine.name, "say which counts it refuses"));
        return FenceFloors.parse(await res.json()).fences;
      })();
      pending.catch(() => floorsRead.delete(machine.id));
      floorsRead.set(machine.id, pending);
    }
    return pending;
  };
  /**
   * Raises the task's fence counts to what the machine refuses below (fleet.md#the-dispatch-fence), before a start of
   * it goes there. A board whose counts went back (a new file) would otherwise send counts the machine refuses. Only
   * this task's, and only up to the catch-up limit (`FENCE_LIMIT`), as a machine's count is taken on trust: one above
   * is passed over and said, and changes nothing here. Answers the count it raised them to, or null.
   */
  const catchUpWith = async (
    machine: { id: string; name: string },
    taskId: string,
    from?: number | null,
  ): Promise<number | null> => {
    const floor = (await floorsOf(machine)).find((f) => f.taskId === taskId);
    if (!floor) return null;
    if (floor.below > FENCE_LIMIT) {
      log.warn(
        `[fleet] ${machine.name} says it refuses a task's work below ${floor.below}, above the limit a board catches up to (${FENCE_LIMIT}); not caught up`,
      );
      return null;
    }
    const raised = services().holds.catchUp(taskId, floor.below, from);
    if (raised !== null) logInfo(log, "fleet", `caught up with ${machine.name}'s fence count for a task: ${raised}`);
    return raised;
  };
  /**
   * Before a start takes its count: catches up if it can, quietly (each try asks again until it has), and not with a
   * machine that runs no project jobs, which is refused before anything is sent.
   */
  const catchUpFirst = async (
    machine: { id: string; name: string },
    taskId: string | null,
    from: number | null,
  ): Promise<number | null> => {
    if (!taskId || deps.fleet.can(machine.id, "projectWork") === false) return null;
    return catchUpWith(machine, taskId, from).catch(() => null);
  };

  /**
   * The dispatch fence (fleet.md#the-dispatch-fence): what a start is checked against right before each POST that would
   * start it on a machine, the first and every retry. It throws a `RunAbandonedError` once the start was stopped, is no
   * longer wanted, its task was approved when it set out and needs approval now or has changed since, or, for a start
   * sent to the task's holder, the task is no longer held there under the same hold. `fence` is the task's fence count
   * when it set out, which the job carries for the machine's own check.
   */
  const dispatchFence = (
    machine: { id: string; name: string },
    request: Pick<RunnerRequest, "signal" | "stillWanted">,
    taskId: string | null,
    held: boolean,
  ) => {
    const s = services();
    const task = taskId ? s.tasks.summary(taskId) : null;
    const approved = task !== null && !isUnapproved(task);
    // What the start carries: a change since, approved again or not, is a start the owner never approved.
    const content = taskId ? s.approvals.contentNow(taskId) : null;
    const generation = taskId && held ? s.holds.generation(taskId) : null;
    let fence = taskId ? s.holds.fence(taskId) : null;
    /** Throws once the task was stopped, or isn't held where it was when this set out. */
    const stillPlaced = (id: string, current: ReturnType<Services["tasks"]["summary"]>) => {
      // Stopped since, by this process or another that shares the database.
      if (fence !== null && services().holds.stoppedFence(id) > fence) {
        throw new RunAbandonedError(`${taskLabel(current)} was stopped`);
      }
      // A stop must be able to count past this start; at the board's last count it couldn't, so nothing goes.
      if (fence !== null && fence >= FENCE_COUNT_MAX) {
        throw new RunAbandonedError(`${taskLabel(current)} has no fence counts left; restore it from a backup`);
      }
      if (generation === null) return;
      const hold = services().holds.get(id);
      if (
        hold?.machineId !== machine.id ||
        services().holds.generation(id) !== generation ||
        services().holds.fence(id) !== fence
      ) {
        throw new RunAbandonedError(`${taskLabel(current)} isn't held by ${machine.name} any more`);
      }
    };
    const check = () => {
      if (request.signal?.aborted) {
        const reason: unknown = request.signal.reason;
        throw reason instanceof RunAbandonedError
          ? reason
          : new RunAbandonedError(`it was stopped: ${messageOf(reason)}`);
      }
      let current: ReturnType<Services["tasks"]["summary"]> | null = null;
      try {
        if (taskId) current = services().tasks.summary(taskId);
      } catch {
        throw new RunAbandonedError("its task was deleted");
      }
      // A stop or a move first: either ends Start planned's entry, where the refusals below may give it back.
      if (taskId && current) stillPlaced(taskId, current);
      if (request.stillWanted && !request.stillWanted()) throw new RunAbandonedError("it is no longer wanted");
      if (!taskId || !current) return;
      // Both give Start planned's entry back: a later pass starts the task as it is then, once it is approved.
      if (approved && isUnapproved(current)) {
        throw new RunAbandonedError(`${taskLabel(current)} needs approval again`, { giveBack: true });
      }
      if (services().approvals.contentNow(taskId) !== content) {
        throw new RunAbandonedError(`${taskLabel(current)} changed since this start set out`, { giveBack: true });
      }
    };
    return {
      check,
      get fence() {
        return fence;
      },
      /**
       * Whether the task was stopped since this set out: by its own count, which a catch-up raised (`reconcile`), so a
       * catch-up is never taken for a stop. An answer that came back after a stop is no answer for the task.
       */
      stopped: () => taskId !== null && fence !== null && services().holds.stoppedFence(taskId) > fence,
      /**
       * Takes the count a catch-up raised the task's to (`catchUpWith`) as this start's own: the only way its count moves.
       * Anything else that moved it since (a hold placed or ended, a stop) still ends the start at the next check.
       */
      reconcile(raised: number | null) {
        if (raised === null || fence === null || raised <= fence || !taskId) return;
        if (services().holds.fence(taskId) === raised) fence = raised;
      },
    };
  };
  type DispatchFence = ReturnType<typeof dispatchFence>;
  const bindTask = (machineId: string, taskId: string, signal?: AbortSignal): DispatchFence =>
    dispatchFence(
      { id: machineId, name: services().fleet.get(machineId).name },
      signal ? { signal } : {},
      taskId,
      holderOf(taskId)?.id === machineId,
    );

  /**
   * Sends an agent run to a machine: the task's holder (`held`), or the machine it was recorded for when no machine holds
   * its task (ADR 0032). Fenced: see `dispatchFence`.
   */
  const sendRun = async (
    machine: { id: string; name: string },
    request: RunnerRequest,
    update: (patch: RunPatch) => void,
    held: boolean,
  ) => {
    const s = services();
    const { run } = request;
    // Bound before anything is awaited: what changes meanwhile ends the start, rather than being taken as how it set out.
    const fenced = dispatchFence(machine, request, run.taskId, held);
    fenced.reconcile(await catchUpFirst(machine, run.taskId, fenced.fence));
    const fence = fenced.check;
    fence();
    const count = fenced.fence;
    const { stillWanted: _stillWanted, signal: _signal, onSession: _onSession, ...sent } = request;
    if (!run.projectId) throw new Error("A run sent to a machine needs a project");
    if (run.taskId && deps.fleet.can(machine.id, "targetBranch") === false) {
      const refused = targetRefusal(machine, run.taskId);
      if (refused) throw new MachineWaitError(refused);
    }
    const task = run.taskId ? s.tasks.summary(run.taskId) : null;
    // Its agent runs there, so the run counts toward that machine's limit, wherever the task goes later.
    if (task && !run.sentTo) s.sail.ranOn(run.id, machine.id);
    // The server's own defaults resolved here, as for a held task's run. A run with its task picks T3 Code or headless
    // as the task does, its agent reading the task from here (ADR 0042); one without has no thread to show it on.
    const configured = readRunnerOptions(request.options, s.sail.engine().agentDefaults);
    const { runner, note } = task
      ? effectiveRunner(request, configured, task, s.settings.get())
      : { runner: "headless" as const, note: null };
    const options = { ...configured, runner };
    const job = await projectJob(machine, run.projectId, {
      id: run.id,
      kind: "project-run",
      request: {
        ...sent,
        options: { ...request.options, ...options },
        ...(note ? { headlessNote: note } : {}),
        ...(task ? { carriedTask: task } : {}),
        ...carriedSkills(machine.id, request.skill),
        ...(userMcpServers(request.tools ?? [], BRAND.id).length > 0
          ? { mcpReady: readyMcpProviders(s, deps.fleet, machine.id) }
          : {}),
      },
    });
    if (task) job.taskId = task.id;
    // A machine told since that it lost the task, or that the task was stopped, refuses it (runnerWork.ts, overtaken).
    if (task && count !== null) job.fence = count;
    /**
     * Each try of the POST: the fence, the board's settings, which must have reached the machine (a refusal ends the
     * start; one not reached is a failed try, asked again), and the fence again as the request is written, after
     * whatever the settings and the machine's check took.
     */
    const gate: SendGate = {
      async before() {
        fence();
        if (run.taskId) fenced.reconcile(await catchUpWith(machine, run.taskId, fenced.fence));
        fence();
        if (task && fenced.fence !== null) job.fence = fenced.fence;
        await syncSettings(machine.id);
        const refused = task && targetRefusal(machine, task.id);
        if (refused) {
          // Came back as an older version: nothing it could be sent is right. Not heard from yet: asked again.
          if (deps.fleet.can(machine.id, "targetBranch") === false) throw new RunAbandonedError(refused);
          throw new Error(refused);
        }
      },
      check: fence,
      ...(request.signal ? { signal: request.signal } : {}),
    };
    try {
      let model: RunPatch["model"] = null;
      const recording = (patch: RunPatch) => {
        if (patch.model) model = patch.model;
        update(patch);
      };
      // The machine says why itself, from the request (headlessNote); this is for one too old to.
      const result = await notingHeadless(
        note,
        request,
        recording,
        async (noted) =>
          (await runJob(machine, job, RUN_GRACE_MS, linkingSession(run.id, noted), gate)) as RunnerResult,
      );
      return await keepUsage(run.id, result, model);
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
   * A command or a script on the machine `to` names: the task's holder (`held`), or the one it was sent to. Fenced as a
   * run is (`dispatchFence`): a stop of its task, or its task moved off the holder, sends no try of it.
   */
  const sentCommand = async <T>(
    kind: "shell" | "script",
    to: SentWork,
    request: Omit<ShellRequest | ScriptRequest, "cwd" | "taskId" | "sentTo" | "signal" | "stillWanted">,
    taskId: string | null | undefined,
    signal: AbortSignal | undefined,
    held: boolean,
    stillWanted: (() => boolean) | undefined,
  ): Promise<T> => {
    const machine = { id: to.machineId, name: services().fleet.get(to.machineId).name };
    const wanted = { ...(signal ? { signal } : {}), ...(stillWanted ? { stillWanted } : {}) };
    const fenced = dispatchFence(machine, wanted, taskId ?? null, held);
    fenced.reconcile(await catchUpFirst(machine, taskId ?? null, fenced.fence));
    const fence = fenced.check;
    fence();
    const count = fenced.fence;
    const projectKind = kind === "shell" ? "project-shell" : "project-script";
    const job = await projectJob(machine, to.projectId, { id: jobId(projectKind), kind: projectKind, request });
    // Named by its task there, so a stop of the task cancels it (jobs.stopFor), and one that came first refuses it.
    if (taskId) job.taskId = taskId;
    if (taskId && count !== null) job.fence = count;
    const gate: SendGate = {
      async before() {
        fence();
        if (taskId) fenced.reconcile(await catchUpWith(machine, taskId, fenced.fence));
        fence();
        if (taskId && fenced.fence !== null) job.fence = fenced.fence;
      },
      check: fence,
      ...(signal ? { signal } : {}),
    };
    return (await runJob(machine, job, COMMAND_GRACE_MS, undefined, gate)) as T;
  };

  const command = <T>(kind: "shell" | "script", request: ShellRequest | ScriptRequest): Promise<T> | null => {
    if (request.sentTo) {
      const { cwd: _folder, taskId, sentTo, signal, stillWanted, ...rest } = request;
      return sentCommand<T>(kind, sentTo, rest, taskId, signal, false, stillWanted);
    }
    const machine = holderOf(request.taskId);
    if (!machine || !request.taskId) return null;
    // A machine keeps no copy of the task: it runs in its folder for the task's project (ADR 0042).
    const { cwd: _folder, taskId, sentTo: _sentTo, signal, stillWanted, ...rest } = request;
    const projectId = services().tasks.summary(taskId).projectId;
    return sentCommand<T>(kind, { machineId: machine.id, projectId }, rest, taskId, signal, true, stillWanted);
  };

  /**
   * A start the user asks for on the machine holding a task (a T3 Code thread, a message into one, a terminal session,
   * one reopened) waits here as a job's grant would: while the machine the task moved from may still start it (ADR
   * 0048, `holds.movingTo`). The machine then holds it to a start lease at the count it was sent with.
   */
  const notMoving = (taskId: string, machine: { id: string; name: string }): void => {
    const moving = services().holds.movingTo(taskId, machine.id);
    if (!moving) return;
    const minutes = Math.max(1, Math.ceil((Date.parse(moving.until) - now()) / 60_000));
    throw new AppError(
      "CONFLICT",
      `${taskLabel(services().tasks.summary(taskId))} is moving to ${machine.name} once ${moving.fromName} has let it go: ` +
        `nothing starts there until then, at most ${minutes} minute${minutes === 1 ? "" : "s"}`,
    );
  };

  /**
   * The count a start the user asks for goes with, which the machine holds it to under a start lease (ADR 0048): bound
   * as the holder is chosen, before anything is awaited, so a take-back, move or stop meanwhile refuses it. As a job's
   * (`dispatchFence`), it is caught up with the count the machine refuses below first (a board file restored with lower
   * counts), and checked once more right before it is sent.
   */
  const userStart = (machine: { id: string; name: string }, taskId: string) => {
    const fenced = bindTask(machine.id, taskId);
    return {
      async fence(): Promise<number> {
        fenced.reconcile(await catchUpFirst(machine, taskId, fenced.fence));
        try {
          fenced.check();
        } catch (error) {
          if (error instanceof RunAbandonedError) throw new AppError("CONFLICT", `Not started: ${error.message}`);
          throw error;
        }
        return fenced.fence!;
      },
    };
  };

  /** A planning start: about no held task, so under no start lease (ADR 0064). */
  const plan = (machine: { id: string; name: string }, path: string, request: { projectId: string }) => {
    notUpdating(machine);
    return askNow(
      machine,
      "planningSessions",
      "start a planning session for several tasks",
      path,
      { ...request, ...folderTarget(services().projects.get(request.projectId), machine.id) },
      `${machine.name} can't be reached`,
    );
  };

  /**
   * The machine a session opens on again where it isn't the one holding its task: the one its link names, as a planning
   * session runs where the user started it. Null when the holder has it. Refused for one a started task left behind.
   */
  const besideHolder = (
    taskId: string,
    linkId: string,
    holder: { id: string; name: string } | null,
  ): { id: string; name: string } | null => {
    const s = services();
    const link = s.links.get(linkId);
    const on = link.kind === "agent_session" ? link.ref.machine : undefined;
    const holderInstance = holder ? s.fleet.get(holder.id).instanceId : null;
    if (!on || on.id === holderInstance) return null;
    const task = s.tasks.summary(taskId);
    if (leftBehind(task, link, holderInstance)) {
      throw new AppError(
        "CONFLICT",
        `This session ran on ${on.name}, and ${taskLabel(task)} has started since without it there. Start a new session on it from the hand-off menu.`,
      );
    }
    const machine = s.fleet.byInstance(on.id);
    if (!machine)
      throw new AppError("CONFLICT", `${on.name}, where this session ran, isn't one of the board's machines`);
    return { id: machine.id, name: machine.name };
  };

  return {
    holder: holderOf,
    can: (machineId, capability) => deps.fleet.can(machineId, capability),
    t3(taskId, request) {
      const machine = holderOf(taskId);
      if (!machine) return null;
      return (async () => {
        const starts = request.op === "start" || request.op === "launch" || request.op === "message";
        if (starts && request.op !== "message") notUpdating(machine);
        if (starts) notMoving(taskId, machine);
        const bound = starts ? userStart(machine, taskId) : null;
        // A machine keeps no copy (ADR 0042): the task goes with the request, and a thread started is linked here.
        const images = request.op === "start" ? (request.input.attachmentIds ?? []) : [];
        await sendLaunchImages(machine, taskId, images);
        const begins = request.op === "start" || request.op === "launch";
        const carried = await (begins ? carriedToStart : carriedOf)(machine, taskId);
        const fence = bound ? await bound.fence() : null;
        const answer = await askNow(machine, "t3", "start T3 Code threads", FLEET_T3_PATH, {
          ...request,
          carried,
          ...(fence !== null ? { fence } : {}),
        });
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
    t3Before: async (machine, request) => {
      notUpdating(machine);
      return askNow(
        machine,
        "launchHandOver",
        "start a T3 Code thread for a task it doesn't hold yet",
        FLEET_T3_PATH,
        { ...request, ...folderTarget(services().projects.get(request.projectId), machine.id) },
        `${machine.name} can't be reached`,
      );
    },
    t3Catalog: async (machine) =>
      T3ModelCatalog.parse(
        await askNow(
          machine,
          "t3Catalog",
          "read its T3 Code's models",
          FLEET_T3_PATH,
          { op: "catalog" },
          `${machine.name} can't be reached`,
        ),
      ),
    prepareSession(taskId, request) {
      const machine = holderOf(taskId);
      if (!machine) return null;
      return (async () => {
        notUpdating(machine);
        notMoving(taskId, machine);
        const bound = userStart(machine, taskId);
        const carried = await carriedToStart(machine, taskId);
        const fence = await bound.fence();
        const answer = await askNow(
          machine,
          request.start ? "detachedSessions" : "sessions",
          request.start ? "start a session by itself" : "start sessions",
          FLEET_SESSIONS_PATH,
          { ...request, carried, fence },
        );
        const result = MachineSessionResult.parse(answer);
        // A machine with no copy of the task answers the session it made, which is linked here (ADR 0042).
        if (!result.session) return { ...result, machine };
        const link = services().links.add(
          taskId,
          { agentSession: result.session, label: request.label },
          request.actor,
        );
        return { ...result, linkId: link.id, machine };
      })();
    },
    async sessionOptions(machine, projectId) {
      const request: MachineDetachedSessionRequest = {
        op: "options",
        projectId,
        ...folderTarget(services().projects.get(projectId), machine.id),
      };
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
    async planInT3(machine, request) {
      return CarriedThread.parse(await plan(machine, FLEET_T3_PATH, request)).thread;
    },
    async planInSession(machine, request) {
      return MachineSessionResult.parse(await plan(machine, FLEET_DETACHED_SESSIONS_PATH, request));
    },
    async openSession(taskId, linkId) {
      const holder = holderOf(taskId);
      const beside = besideHolder(taskId, linkId, holder);
      const machine = beside ?? holder;
      if (!machine) {
        throw new AppError(
          "CONFLICT",
          "No connected machine holds this session's task, so it can't be opened from here",
        );
      }
      // Reopening resumes an ended session: a start like any other the user asks for.
      notUpdating(machine);
      if (!beside) notMoving(taskId, machine);
      // Only the holder's is a start on the task, under its lease (ADR 0048).
      const bound = beside ? null : userStart(machine, taskId);
      const carried = await carriedOf(machine, taskId);
      const request: MachineDetachedSessionRequest = {
        op: "open",
        taskId,
        linkId,
        carried,
        ...(bound ? { fence: await bound.fence() } : {}),
      };
      const answer = await askNow(
        machine,
        "detachedSessions",
        "open a session by itself",
        FLEET_DETACHED_SESSIONS_PATH,
        request,
        ...(beside ? [`${machine.name} can't be reached`] : []),
      );
      return { ...MachineSessionOpened.parse(answer), machine };
    },
    runner: (local) => ({
      start(request, update = () => {}) {
        if (request.run.sentTo) return sendRun(request.run.sentTo, request, update, false);
        const machine = holderOf(request.run.taskId);
        if (!machine) return local.start(request, update);
        // A machine keeps no copy: the run goes with its task (ADR 0042). A nudge goes too, never to `local`, which on
        // Cortex runs no agent: the machine posts it into the task's thread when that is in its own T3 Code, and
        // otherwise starts the work afresh from the branch the request names (createMachineRunner).
        return sendRun(machine, request, update, true);
      },
    }),
    shell: (request) => command<ShellResult>("shell", request),
    script: (request) => command<ScriptResult>("script", request),
    taskless,
    tasklessNow: (machineId) => tasklessGoing.get(machineId) ?? 0,
    carried: (taskId, machineId) =>
      carriedToStart({ id: machineId, name: services().fleet.get(machineId).name }, taskId),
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
          .flatMap((run) =>
            services().sail.ranOnOf(run) === machine.id && run.worktreePath ? [run.worktreePath] : [],
          );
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
    async providerReport(machineId, request) {
      const known = services().fleet.get(machineId);
      // Counted as disconnected: not asked, so the page isn't held up for a timeout it would get anyway.
      if (known.disconnectedAt !== null) return { kind: "offline", lastSeenAt: known.lastSeenAt };
      if (deps.fleet.can(machineId, "providerReports") === false) {
        return {
          kind: "needsUpdate",
          error: `${known.name} runs a version that can't say what its agents are; update it first`,
        };
      }
      try {
        const res = await deps.fleet.request(machineId, FLEET_PROVIDERS_PATH, json("POST", request), {
          timeoutMs: PROVIDER_REPORT_TIMEOUT_MS,
        });
        if (!res.ok) {
          const error = await refusal(res, known.name, "say what its agents are");
          return res.status === 404 ? { kind: "needsUpdate", error } : { kind: "unanswered", error };
        }
        return { kind: "answered", report: MachineProviderReport.parse(await res.json()) };
      } catch (error) {
        return { kind: "unanswered", error: `${known.name} didn't answer: ${messageOf(error)}` };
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
      // Both switches are checked here first: the board's, and the machine's own as it last reported it. The machine
      // checks both again (its own at every ask), so a read these miss, or one its owner switched off since, is refused.
      if (!services().fleet.sharesSessions(machine.id)) {
        return Promise.reject(new AppError("CONFLICT", notSharingSessions(name)));
      }
      if (deps.fleet.machineSharesSessions?.(machine.id) === false) {
        return Promise.reject(new AppError("CONFLICT", keptOnMachine(name)));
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
          const body = ApiErrorBody.safeParse(
            await res
              .clone()
              .json()
              .catch(() => null),
          );
          // One of its switches is off: said with the name this board knows it by.
          const refused = SessionsNotShared.safeParse(body.data?.error.details).data;
          if (refused) {
            throw new AppError(
              "CONFLICT",
              refused.sessions === "kept-on-machine" ? keptOnMachine(name) : notSharingSessions(name),
            );
          }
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
    clisCurrent,
    bindTask,
    observeSettings,
  };
}
