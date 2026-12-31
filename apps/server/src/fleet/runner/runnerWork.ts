import { homedir } from "node:os";
import {
  SAIL_START_PLANNED,
  CarriedSkills,
  SailRun,
  MACHINE_OPERATION_KIND,
  MAX_OPERATION_TIMEOUT_MS,
  MachineOperationRequest,
  MachineProjectJobKind,
  MachineProjectJobRequest,
  BOARD_RESTARTED_ERROR,
  UpdateSettingsInput,
  BRAND,
  customEnvName,
  implementingThread,
  ProviderId,
  providerOffered,
  providerSetting,
  type AppSettings,
  type AgentSessionRef,
  type T3ThreadRef,
  type Project,
  type MachineJobState,
  type MachineT3Status,
  type ProvidersStatus,
  type TaskLink,
  type TaskSummary,
  t3Trouble,
} from "@repo/contracts";
import { z } from "zod";
import { effectiveRunner, needsHeadless, readRunnerOptions, withNote } from "../../sail/runnerOptions.ts";
import { RunAbandonedError, type Runner, type RunnerRequest, type RunPatch } from "../../sail/types.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunScript, ScriptRequest } from "../../integrations/scriptRunner.ts";
import type { T3Integration } from "../../integrations/t3/t3.ts";
import type { RunShell } from "../../integrations/shellCommand.ts";
import type { TaskStopper } from "../../integrations/agents/stopTask.ts";
import { redact } from "../../integrations/agents/claudeTranscript.ts";
import type { RunToolScope } from "../../mcp/runTokens.ts";
import { track } from "../../integrations/loopMonitor.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { CarriedLinker } from "./carriedLinks.ts";
import type { FolderGate } from "./folderReads.ts";
import type { JobHandler, MachineJobs } from "./jobs.ts";
import { operationExec, type MachineOperation } from "./operations.ts";
import { openProjectFolder } from "./projectFolders.ts";
import { MACHINE_SETTING_KEYS, SESSION_UPDATE, THREAD_UPDATE } from "../shared/work.ts";
import type { LeasedJob, StartLease } from "./startLease.ts";

// What a runner does for its board (docs/features/fleet.md#work-on-the-machine): a run with the same runner code a
// board uses (in this machine's own T3 Code or headless), with the task the board sent along, and a custom automation's
// command or script, in this machine's own checkout and as its own user.

type ThreadLinkOf = Extract<TaskLink, { kind: "t3_thread" }>;

/**
 * A run as a runner starts it, whoever asked: from origin's copy of its base, since only what was pushed is here, and
 * headless unless `keepRunner` (this machine's T3 Code can take it: `createMachineRunner`). Its runner is decided: the
 * local runner doesn't apply the task's pick on top.
 */
export function asRunnerRequest(request: RunnerRequest, keepRunner = false): RunnerRequest {
  return {
    ...request,
    kind: "start",
    options: keepRunner ? request.options : { ...request.options, runner: "headless" },
    runnerDecided: true,
    workspace: { ...request.workspace, fromOrigin: true },
  };
}

/** Why this machine's T3 Code can't take a run, in the words of "Ran headless on engine: …"; null when it can. */
export function t3StateBlocker(status: MachineT3Status): string | null {
  switch (status.state) {
    case "connected":
      return null;
    case "read-only":
      return "its T3 Code connection can only read, so it can't start threads";
    case "not-connected":
      return "its T3 Code isn't connected";
    case "not-running": {
      const trouble = t3Trouble(status);
      if (trouble) return `T3 Code is running there but ${trouble.says}`;
      return status.detail ? `T3 Code isn't answering there (${status.detail})` : "T3 Code isn't running there";
    }
    case "error":
      return `its T3 Code refused the connection${status.detail ? ` (${status.detail})` : ""}`;
  }
}

/**
 * Why this runner can't start a T3 Code thread for a task now, or null when it can: its T3 Code's state, looked at
 * again when it isn't connected (the cached status can be a minute stale, and is empty just after a restart), then
 * whether it has the task's project, found as a launch finds it.
 */
export function createT3Blocker(deps: {
  services: () => Pick<Services, "projects">;
  t3: Pick<T3Integration, "test" | "projectFor">;
  /** This machine's T3 Code, as `/fleet/status` reports it. */
  status: () => MachineT3Status;
  /**
   * Why an agent in a T3 Code thread here couldn't reach this runner's MCP server, or null when it can. The thread
   * gets only the servers the user's CLI config names, unlike a headless run, which is given this runner's; without
   * one, it couldn't read its task.
   */
  agentMcp?: () => Promise<string | null>;
}): (task: Pick<TaskSummary, "projectId">) => Promise<string | null> {
  return async (task) => {
    if (t3StateBlocker(deps.status())) await deps.t3.test().catch(() => null);
    const off = t3StateBlocker(deps.status());
    if (off) return off;
    const project = deps.services().projects.get(task.projectId);
    let found: boolean;
    try {
      found = (await deps.t3.projectFor(project.id)) !== null;
    } catch (error) {
      return `its T3 Code couldn't say whether it has ${project.title} (${messageOf(error)})`;
    }
    if (!found) {
      return `its T3 Code has no project for ${project.title}; add it under Settings › Projects`;
    }
    return deps.agentMcp ? deps.agentMcp() : null;
  };
}

/**
 * Why an agent in a T3 Code thread on this runner couldn't reach its MCP server, from the providers' check: no CLI
 * found here has an entry pointing at it. Which CLI T3 Code will run isn't known before the launch, so any one counts.
 */
export async function agentMcpBlocker(status: () => Promise<ProvidersStatus>): Promise<string | null> {
  let providers: ProvidersStatus;
  try {
    providers = await status();
  } catch (error) {
    return `its CLIs' MCP servers couldn't be checked (${messageOf(error)})`;
  }
  if (providers.providers.some((p) => p.cli?.found && p.mcp?.registered)) return null;
  return `none of its CLIs has an MCP server for ${BRAND.name} on it, which an agent in a T3 Code thread needs to read its task; add one to use T3 Code`;
}

/**
 * Whether a thread is in this machine's own T3 Code: one it started (or an agent linked here) names this machine,
 * which holds while its T3 Code is down (unless T3 Code now reports another environment: it was set up again); one
 * with no machine is in it when it is in the environment T3 Code reports now (a board's own runner, from before it was
 * removed, shared that board's T3 Code, whose threads name no machine).
 */
export const isOwnThread = (link: ThreadLinkOf, machineId: string, environmentId: string | null): boolean =>
  link.ref.machine
    ? link.ref.machine.id === machineId && (environmentId === null || link.ref.environmentId === environmentId)
    : environmentId !== null && link.ref.environmentId === environmentId;

/**
 * The runner a machine's runs go through, whoever started them (its own Sail, or a job its board sent): a run
 * set to T3 Code (or Auto) starts a thread in this machine's T3 Code when it is connected and has the task's project
 * there, else runs headless and says why on its detail. A nudge goes into the task's thread when that is in this
 * machine's T3 Code and it can be reached; otherwise the work starts afresh, from the branch the request names.
 */
export function createMachineRunner(deps: {
  services: () => Pick<Services, "tasks" | "sail" | "settings">;
  local: Runner;
  /** Why this machine can't start a T3 Code thread for the task now (`createT3Blocker`), or null. */
  t3Blocker: (task: TaskSummary) => Promise<string | null>;
  /** Whether a thread is in this machine's T3 Code, which alone can message it. */
  ownThread: (link: ThreadLinkOf) => boolean;
}): Runner {
  return {
    async start(request, update = () => {}) {
      const s = deps.services();
      const name = s.settings.get().machineName;
      // A Cortex's task comes with the run (ADR 0042); a held one is read here.
      const task = request.carriedTask ?? (request.run.taskId ? s.tasks.summary(request.run.taskId) : null);
      const configured = readRunnerOptions(request.options, s.sail.engine().agentDefaults);
      // The task's own pick and the run's model over the board's runner, as the runner here applies them. Cortex has
      // counted them already, unless it is an older one.
      const { runner, note } = effectiveRunner(request, configured, task, s.settings.get());
      const headlessNote = note ?? request.headlessNote;
      const wantsT3 = task !== null && runner !== "headless" && !needsHeadless(request);
      const notes: string[] = [];
      if (request.kind === "nudge") {
        const thread = task ? implementingThread(task) : null;
        // A thread in this machine's own T3 Code is nudged as a board nudges one: a T3 Code that is briefly down is
        // waited for, and one that refuses fails the run. Never a second agent on the branch beside a thread that may
        // pick up again; the thread needs no project mapping to be messaged either.
        if (thread && deps.ownThread(thread)) return deps.local.start(request, update);
        if (!request.workspace?.branch) {
          throw new Error(`The task's T3 Code thread is in another T3 Code than ${name}'s, and nothing names a branch`);
        }
        // Only another T3 Code's thread (the board's, from before the hand-over) can never be messaged from here.
        notes.push(
          `Started afresh on ${name}: ${thread ? "the task's T3 Code thread is in another T3 Code" : "the task has no T3 Code thread to nudge"}.`,
        );
      }
      if (headlessNote) notes.push(headlessNote);
      const blocker = task && wantsT3 ? await deps.t3Blocker(task) : null;
      const keep = wantsT3 && !blocker;
      if (wantsT3 && blocker) notes.push(`Ran headless on ${name}: ${blocker}.`);
      // The runner as decided here, the task's pick included: a T3 Code pick over a headless automation stays T3.
      const sent = asRunnerRequest(keep ? { ...request, options: { ...request.options, runner } } : request, keep);
      if (notes.length === 0) return deps.local.start(sent, update);
      const top = notes.join("\n");
      update({ detail: top });
      const result = await deps.local.start(sent, (patch) => update(withNote(top, patch)));
      return withNote(top, result);
    },
  };
}

const RunParams = z.object({
  request: z.looseObject({
    run: SailRun,
    prompt: z.string(),
    operation: z.string(),
    options: z.record(z.string(), z.unknown()),
  }),
});
const ShellParams = z.object({
  request: z.object({ command: z.string(), env: z.record(z.string(), z.string()), timeoutMs: z.number().positive() }),
});
const ScriptParams = z.object({
  request: z.object({
    language: z.string(),
    body: z.string(),
    env: z.record(z.string(), z.string()),
    context: z.unknown(),
    timeoutMs: z.number().positive(),
  }),
});

/**
 * The tools of a run a cloud server sent, as this machine serves them: what reads or changes the board is asked of the
 * server, and pull requests are read here, with this machine's own sign-in to the git host.
 */
const toolsHere = (tools: RunToolScope, projectId: string): RunToolScope => ({
  ...tools,
  ...(tools.board ? { board: { ...tools.board, projectId, onServer: true } } : {}),
  ...(tools.host ? { host: { projectId, onServer: true } } : {}),
});

export interface RunnerWork {
  /**
   * Starts a job Cortex sent: work in a project (a task's comes with its project), or an operation without one. Throws
   * VALIDATION for one this version can't do (or arguments it can't take), CONFLICT for a project with no checkout or
   * whose folder doesn't open. The folder is looked up first, so what says the job may start is checked after that.
   */
  start(request: unknown, opts?: { epoch?: number | null }): Promise<MachineJobState>;
  /**
   * A job's state, `after` an update and waiting up to `wait` ms as `MachineJobs.read`. A run's job this machine no
   * longer has in memory (it restarted, or forgot it) is answered from its record of the run: how it ended, or that
   * it never came (`started: false`).
   */
  read(id: string, after: number, wait: number): Promise<MachineJobState>;
  /**
   * Takes the board's settings as this machine's own. `cliPaths` says where each CLI the board set a path for is here
   * (null: its name on PATH); every other CLI keeps the path the machine has.
   */
  applySettings(settings: Record<string, unknown>, cliPaths?: Partial<Record<ProviderId, string | null>>): void;
}

export function createRunnerWork(deps: {
  services: () => Services;
  jobs: MachineJobs;
  /** The machine's runner (`createMachineRunner`). */
  runner: Runner;
  /** A run ended, with the session it had: its link's state is read again at once. */
  runEnded?: (sessionId: string) => void;
  runShell: RunShell;
  runScript: RunScript;
  /** The operations a task-less job may name. */
  operations: readonly MachineOperation[];
  /** Where a machine-wide operation runs: the user's home folder. */
  home?: () => string;
  /** Opens a project's folder before any work in it; the runner's own unless a test sets it. */
  folderGate?: FolderGate;
  /** Links what a run of a carried task started on Cortex too, in case the update that carries it is lost. */
  linker?: CarriedLinker;
  /**
   * Readies the branch a carried task goes into before its run starts: an epic's branch the board made is made again
   * when origin has lost it, and with `starts` (the run starts from it) any other has to be there still. It may wait its
   * turn for minutes, past the end of the run: `stillAllowed` throws then, and is asked before each git step.
   */
  readyTarget?: (task: TaskSummary, starts: boolean, stillAllowed?: () => Promise<void>) => Promise<void>;
  /** Stops a task's work here: a run's job registers what it does before its agent starts, and asks it after. */
  stopper?: Pick<TaskStopper, "guard" | "stops">;
  /**
   * Asks Cortex whether a start it sent may still launch (`startCheck`): why not, and whether Start planned's
   * entry is given back for it, or null.
   */
  startCheck?: (runId: string) => Promise<{ why: string; giveBack: boolean } | null>;
  /**
   * The start lease of a task's job Cortex sent with its count (ADR 0048, `startLeaseFor`), which refuses when the store
   * works for no Cortex by then. Every step of the job that starts something waits on it.
   */
  leases?: (job: LeasedJob, signal?: AbortSignal) => StartLease;
  log?: Logger;
}): RunnerWork {
  const log = deps.log ?? console;
  const operations = new Map(deps.operations.map((op) => [op.spec.id, op]));
  const machineName = () => deps.services().settings.get().machineName;

  const openFolder = (folder: string) =>
    openProjectFolder(folder, { gate: deps.folderGate, home: (deps.home ?? homedir)() });

  /** The folder an operation runs in: home, or this machine's checkout of one of the board's projects. */
  const operationCwd = async (target: MachineOperationRequest["target"]): Promise<string> => {
    if (target.scope === "machine") return (deps.home ?? homedir)();
    const copies = deps.services().workingCopies;
    const project =
      target.project?.folder && target.project.remote === null && target.project.id === target.projectId
        ? await copies.folderProject(target.project)
        : copies.projectFor({
            id: target.projectId,
            // Found by the board's id alone: the copy of it this machine made when it first had one of its tasks.
            title: "",
            remote: null,
            remoteUrl: null,
          });
    if (!project) {
      throw new AppError("CONFLICT", `That project isn't set up on ${machineName()}, so nothing runs for it here`);
    }
    if (!project.workspaceRoot) {
      throw new AppError("CONFLICT", `${project.title} has no checkout on ${machineName()} to run that in`);
    }
    return project.workspaceRoot;
  };

  /** Checks a task-less job against what this machine does and starts it, with its timeout, cancellable. */
  const startOperation = async (raw: unknown): Promise<MachineJobState> => {
    const parsed = MachineOperationRequest.safeParse(raw);
    if (!parsed.success) {
      throw new AppError("VALIDATION", `That job isn't one this machine can read: ${parsed.error.issues[0]?.message}`);
    }
    const request = parsed.data;
    const operation = operations.get(request.operation);
    if (!operation) {
      throw new AppError(
        "VALIDATION",
        `${machineName()}'s version doesn't know the operation "${request.operation}"; update it`,
      );
    }
    const { spec } = operation;
    if (!spec.scopes.includes(request.target.scope)) {
      throw new AppError(
        "VALIDATION",
        `The operation "${spec.id}" doesn't run ${request.target.scope === "machine" ? "machine-wide" : "in a project"}`,
      );
    }
    const args = spec.args.safeParse(request.args);
    if (!args.success) {
      throw new AppError(
        "VALIDATION",
        `The operation "${spec.id}" can't take those arguments: ${args.error.issues[0]?.message}`,
      );
    }
    // One that carries a task (a task's review) is that task's work here: a stop or give-up of the task cancels it, and
    // its worktree isn't cleaned up under it.
    const carried = (args.data as { carried?: { task?: { id?: unknown } } }).carried?.task?.id;
    const job = typeof carried === "string" ? { ...request, taskId: carried } : request;
    // Sent again while it runs, its answer lost: told as it stands, whatever its folder does now.
    overtaken(job);
    const known = deps.jobs.known(request.id);
    if (known && (known.state === "running" || !spec.joinsRunningOnly)) return known;
    const stopped = stopWatch(job);
    const cwd = await operationCwd(request.target);
    const timeoutMs = Math.min(request.timeoutMs, spec.timeoutMs, MAX_OPERATION_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const handler: JobHandler<MachineOperationRequest> = async (_job, update, signal) => {
      // Overtaken while it waited to start (a stop or loss of its task came first): nothing of it runs.
      stopped();
      // A task's operation starts only under its start lease, checked again before each process it starts (ADR 0048).
      const lease = leaseOf(job, signal);
      const stillAllowed = lease ? () => lease.check() : undefined;
      await stillAllowed?.();
      if (request.target.scope === "project") await openFolder(cwd);
      signal.throwIfAborted();
      try {
        const run = () =>
          operation.run({
            args: args.data,
            cwd,
            signal,
            update,
            ...(stillAllowed ? { stillAllowed } : {}),
            exec: operationExec(cwd, signal, deadline, stillAllowed),
          });
        // An agent's goes on for minutes, waiting: it would be named in every stall.
        return await (spec.agent ? run() : track(`operation ${spec.id}`, run));
      } catch (error) {
        // A refusal of its lease (or of its start) is told as the abandonment it is, not as the operation failing.
        if (signal.aborted || error instanceof RunAbandonedError) throw error;
        // What an operation fails with may quote what a program printed.
        throw new Error(redact(messageOf(error)), { cause: error });
      }
    };
    // A finished job of the same id is dropped first, so this send starts afresh rather than answering its outcome.
    if (spec.joinsRunningOnly) deps.jobs.forget(request.id);
    // Cortex sent it before a stop or loss of its task that came here first, or while its folder was looked up.
    stopped();
    return deps.jobs.start(job, logged(`operation ${spec.id} (job ${request.id})`, handler), {
      timeoutMs,
      cancellable: true,
      agent: spec.agent ?? false,
    });
  };

  /** A job's handler that says when the board's job came and how it ended, by its kind, id and task only. */
  const logged =
    <R extends MachineOperationRequest | MachineProjectJobRequest>(
      label: string,
      handler: JobHandler<R>,
    ): JobHandler<R> =>
    async (job, update, signal) => {
      const startedAt = Date.now();
      logInfo(log, "fleet", `${label}: started for the board`);
      try {
        const result = await handler(job, update, signal);
        logInfo(log, "fleet", `${label}: done after ${elapsed(Date.now() - startedAt)}`);
        return result;
      } catch (error) {
        const how = signal.aborted ? "cancelled" : `failed: ${messageOf(error).slice(0, 200)}`;
        logInfo(log, "fleet", `${label}: ${how} after ${elapsed(Date.now() - startedAt)}`);
        throw error;
      }
    };

  /**
   * This machine's project for work a cloud server sent it with no held task (ADR 0032). One with a repository must be
   * set up here first; one without works in the folder the board keys it by here, or in a project of its own with no
   * folder, as a task of it would.
   */
  const sentProject = async (copied: MachineProjectJobRequest["project"]): Promise<Project> => {
    const { workingCopies } = deps.services();
    if (copied.remote === null) return workingCopies.folderProject(copied);
    const known = workingCopies.projectFor(copied);
    if (known?.workspaceRoot) return known;
    throw new AppError(
      "CONFLICT",
      `${copied.title} isn't set up on ${machineName()}, so nothing runs for it here: choose its folder under Settings › Projects`,
    );
  };

  /** `work`, or the signal's reason as soon as it is aborted, whichever comes first. */
  const untilAborted = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      // Also when it was aborted already: the work goes on by itself, and how it ends is nobody's then.
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });

  const projectHandlers = (
    project: Project,
    stoppedSince: () => void,
  ): Record<MachineProjectJobKind, JobHandler<MachineProjectJobRequest>> => {
    const folder = async (signal: AbortSignal): Promise<string> => {
      if (!project.workspaceRoot) throw new Error(`${project.title} has no repository on this machine to run that in`);
      await openFolder(project.workspaceRoot);
      signal.throwIfAborted();
      return project.workspaceRoot;
    };
    return {
      "project-run": async (job, update, signal) => {
        const s = deps.services();
        const sent = RunParams.parse(job.params).request as unknown as RunnerRequest;
        // The task Cortex sent with the run, in this machine's project for it: there is no copy of it here.
        const task = sent.carriedTask ? { ...sent.carriedTask, projectId: project.id } : null;
        // Its start lease (ADR 0048): the runner checks it at each step that starts something, up to the agent itself.
        const lease = task ? leaseOf({ ...job, taskId: task.id }, signal, sent.run.id) : null;
        // The dispatch fence's side here (fleet.md#the-dispatch-fence): one overtaken when it came is refused by the
        // handler; nor does its agent start once the task is stopped or taken from here while it readies (`stopWatch`).
        const checkoutPath = project.workspaceRoot;
        if (checkoutPath) await folder(signal);
        stoppedSince();
        // The server's run, kept here so this machine counts it, can tell how it ended and cleans up its worktree.
        // No copy of the task here, so no task on the row: it names the task by id instead (`adoptedForTask`), for the
        // give-up, the code state and the cleanup to find its worktree.
        // With the count it was sent under, which a late give-up of an earlier loss leaves alone (runnerRelease).
        const adopted = s.sail.adopt({ ...sent.run, taskId: null, checkoutPath }, project.id, task?.id, job.fence);
        if (adopted.status !== "running") throw new RunAbandonedError("it ran on this machine already");
        const record = (patch: RunPatch) => {
          try {
            s.sail.update(adopted.id, patch);
          } catch (error) {
            log.warn(`[fleet] couldn't record run ${adopted.id}: ${messageOf(error)}`);
          }
          update(patch);
        };
        update({ checkoutPath });
        try {
          // Under its lease before it readies anything: the integration branch's fetch and push, and the skills.
          await lease?.check();
          const ready = async (stopped?: AbortSignal) => {
            if (task) {
              await deps.readyTarget?.(task, Boolean(sent.workspace?.prBase), async () => {
                stoppedSince();
                await lease?.check();
                // Ended while it waited: nobody listens to this any more, so it has to end itself.
                stopped?.throwIfAborted();
              });
              stopped?.throwIfAborted();
            }
            // The skill its automation names, as Cortex says this machine should have it: in place before the agent looks.
            const skills = CarriedSkills.safeParse(sent.carriedSkills);
            if (skills.success) await s.skillSync.install(skills.data);
          };
          // Stoppable while it readies: the task's integration branch waits its turn and is fetched, which takes no signal,
          // so a stop ends the wait at once. A fetch going on finishes by itself, and nothing after it starts.
          if (task && deps.stopper) {
            await deps.stopper.guard(
              task.id,
              sent.label ?? sent.run.automation,
              (stopped) => untilAborted(ready(stopped), stopped),
              job.fence,
            );
          } else await ready();
          const decided = asRunnerRequest(
            {
              ...sent,
              run: adopted,
              ...(job.fence === undefined ? {} : { fence: job.fence }),
              // The folder is this machine's, for a run that is told of one; the server has none.
              ...(sent.repo === undefined ? {} : { repo: project.workspaceRoot }),
              ...(sent.runTools ? { runTools: toolsHere(sent.runTools, project.id) } : {}),
              ...(lease ? { stillAllowed: () => lease.check(), stillHolds: () => lease.holds() } : {}),
              ...(task
                ? {
                    carriedTask: task,
                    onSession: (session: AgentSessionRef) => {
                      update({ [SESSION_UPDATE]: session });
                      void deps.linker?.link(task.id, { agentSession: session, label: sent.run.summary }, "sail");
                    },
                    onThread: (thread: T3ThreadRef) => {
                      update({ [THREAD_UPDATE]: thread });
                      void deps.linker?.link(task.id, { t3Thread: thread }, "sail");
                    },
                  }
                : {}),
              // With its task, the machine's runner picks T3 Code or headless as for any task (createMachineRunner).
              // A start of it asks Cortex once more right before its agent launches, after every wait here: an agent
              // linked to the task may have gone back to work meanwhile (startRefusalOf).
              ...(task && sent.run.automation === SAIL_START_PLANNED && deps.startCheck
                ? {
                    beforeLaunch: async () => {
                      const refusal = await deps.startCheck!(sent.run.id);
                      if (refusal) throw new RunAbandonedError(refusal.why, { giveBack: refusal.giveBack });
                    },
                  }
                : {}),
            },
            task !== null,
          );
          // Still a nudge, for the machine's runner to post into the task's thread when that is in this machine's T3
          // Code, or to start afresh from the branch it names when not (createMachineRunner).
          const request: RunnerRequest = sent.kind === "nudge" ? { ...decided, kind: "nudge" } : decided;
          // Its lease first, whatever runner takes it (ADR 0048): the runner asks it again at each step it starts.
          await lease?.check();
          // Right before the start, with nothing awaited between: a stop that came after the guard ended still counts.
          stoppedSince();
          const result = await deps.runner.start(request, record);
          const { result: _text, output: _output, usage: _usage, ...patch } = result;
          s.sail.settle(adopted.id, "succeeded", patch);
          return result;
        } catch (error) {
          s.sail.settle(adopted.id, "failed", { error: messageOf(error) });
          throw error;
        }
      },
      "project-shell": async (job, _update, signal) => {
        const { request } = ShellParams.parse(job.params);
        const cwd = await folder(signal);
        // A task's command starts only under its start lease (ADR 0048).
        await leaseOf(job, signal)?.check();
        return deps.runShell({ ...request, env: envIn(request.env, cwd), cwd, signal });
      },
      "project-script": async (job, _update, signal) => {
        const { request } = ScriptParams.parse(job.params);
        const cwd = await folder(signal);
        // A task's script starts only under its start lease, asked again once its file is written (ADR 0048).
        const lease = leaseOf(job, signal);
        await lease?.check();
        return deps.runScript({
          ...request,
          env: envIn(request.env, cwd),
          context: contextIn(request.context, cwd),
          cwd,
          signal,
          ...(lease ? { beforeStart: () => lease.check() } : {}),
        } as ScriptRequest);
      },
    };
  };

  /**
   * What a command or script is told of its project's folder: the one it runs in here. Cortex has none for a folder
   * project (no checkout it knows of) and only a `~` path for one under the home folder.
   */
  const projectPath = customEnvName("PROJECT_PATH");
  const envIn = (env: Record<string, string>, cwd: string): Record<string, string> =>
    projectPath in env ? { ...env, [projectPath]: cwd } : env;
  const contextIn = (context: unknown, cwd: string): unknown => {
    if (!context || typeof context !== "object" || !("project" in context)) return context;
    const { project } = context;
    return project && typeof project === "object" ? { ...context, project: { ...project, path: cwd } } : context;
  };

  /** The start lease of a job of a task Cortex sent with its count; null for one without. */
  const leaseOf = (
    job: { id: string; taskId?: string; fence?: number },
    signal?: AbortSignal,
    runId?: string,
  ): StartLease | null =>
    job.taskId && job.fence !== undefined && deps.leases
      ? deps.leases({ id: job.id, taskId: job.taskId, fence: job.fence, ...(runId ? { runId } : {}) }, signal)
      : null;

  /**
   * Refuses a task's job that Cortex sent before it took the task from this machine or stopped it (its fence count is
   * below what this machine was told since), however late its request came or however often it was retried.
   */
  const overtaken = (job: { taskId?: string; fence?: number }): void => {
    if (!job.taskId || job.fence === undefined || !deps.services().holds.revoked(job.taskId, job.fence)) return;
    throw new RunAbandonedError(`its task was taken from ${machineName()} or stopped after this was sent`);
  };

  /**
   * Refuses a task's job once the task was stopped or taken from here since now, as the job comes: its folder is looked up
   * and its work readied before anything of it is there to be stopped.
   */
  const stopWatch = (job: { taskId?: string; fence?: number }): (() => void) => {
    const { taskId } = job;
    const stops = () => (taskId ? (deps.stopper?.stops(taskId) ?? 0) : 0);
    const atArrival = stops();
    return () => {
      // A job with a count goes by it alone: a late stop of an older placement doesn't end it (`overtaken` does).
      if (job.fence === undefined && stops() !== atArrival) {
        throw new RunAbandonedError("its task was stopped before it started");
      }
      overtaken(job);
    };
  };

  const startInProject = async (raw: unknown, epoch: number | null): Promise<MachineJobState> => {
    const request = MachineProjectJobRequest.parse(raw);
    // A run this machine already took, whose job it forgot (a restart, or one read and deleted) while the board's
    // answer was lost: told as its record says. Starting it again would be a second agent on the same work.
    const taken = (): MachineJobState | null =>
      deps.jobs.known(request.id) ??
      (request.kind === "project-run" && deps.services().sail.adopted(request.id) ? fromRecord(request.id, 0) : null);
    const before = taken();
    if (before) return before;
    const stopped = stopWatch(request);
    const project = await sentProject(request.project);
    // Sent again while its folder was looked up, and started from there.
    const meanwhile = taken();
    if (meanwhile) return meanwhile;
    const handler: JobHandler<MachineProjectJobRequest> = async (job, update, signal) => {
      stopped();
      return projectHandlers(project, stopped)[request.kind](job, update, signal);
    };
    const { title } = project;
    // Which connection it came over, for the log: its start grants are asked over the one open then (ADR 0048).
    const over = epoch === null ? "" : ` (connection ${epoch})`;
    return deps.jobs.start(request, logged(`${request.kind} job ${request.id} in ${title}${over}`, handler));
  };

  /** A run's job as its record here tells it, for one no longer in memory. */
  const fromRecord = (id: string, after: number): MachineJobState => {
    const s = deps.services();
    const row = s.sail.adopted(id);
    if (!row) return { id, state: "unknown", updates: [], started: false };
    const patch: RunPatch = {
      runner: row.runner,
      sessionId: row.sessionId,
      threadUrl: row.threadUrl,
      worktreePath: row.worktreePath,
      checkoutPath: row.checkoutPath ?? null,
      costUsd: row.costUsd,
      detail: row.detail,
      exitCode: row.exitCode,
      model: row.model,
      // Raised by the runner while the run went on (a replaced push guard); a replay never clears it.
      ...(row.needsAttention ? { needsAttention: true } : {}),
    };
    // Everything it recorded, as one update the board applies as it would the job's own.
    const updates = after < 1 ? [{ seq: 1, patch: patch as Record<string, unknown> }] : [];
    if (row.status === "succeeded") {
      return { id, state: "done", updates, result: { ...patch, result: null } };
    }
    // Still going in the record, with no job: this machine restarted before its `recover` caught up with it.
    const cutShort = row.status !== "failed" || (row.error ?? "").startsWith(BOARD_RESTARTED_ERROR);
    const name = s.settings.get().machineName;
    return {
      id,
      state: "failed",
      updates,
      error: {
        message: cutShort
          ? `${name} restarted while this run was going, so it was cut short`
          : (row.error ?? "The run failed on the machine"),
      },
    };
  };

  return {
    async start(raw, opts = {}) {
      // A task-less job is checked against the operations.
      if ((raw as { kind?: unknown } | null)?.kind === MACHINE_OPERATION_KIND) return startOperation(raw);
      if (MachineProjectJobKind.safeParse((raw as { kind?: unknown } | null)?.kind).success) {
        return startInProject(raw, opts.epoch ?? null);
      }
      // A job for a task: this machine keeps no copy of it (ADR 0042), so the job comes with its project instead.
      throw new AppError("VALIDATION", "This machine runs work only with its project; update the board");
    },

    async read(id, after, wait) {
      const state = await deps.jobs.read(id, after, wait);
      return state.state === "unknown" ? fromRecord(id, after) : state;
    },

    applySettings(settings, cliPaths) {
      const s = deps.services();
      const own = s.settings.get();
      // Each key on its own: one a newer board shapes differently is left as it was, and the rest still apply.
      const patch: Record<string, unknown> = {};
      for (const key of MACHINE_SETTING_KEYS) {
        if (settings[key] === undefined) continue;
        const parsed = UpdateSettingsInput.shape[key].safeParse(settings[key]);
        if (parsed.success && parsed.data !== undefined) patch[key] = parsed.data;
      }
      const input = patch as UpdateSettingsInput;
      if (input.providers) {
        // Which providers are on is the board's; where each CLI is on this machine is as the board set it for this
        // machine (a path, or null where it cleared one) or, for a provider it never set, as it was here.
        const listed = input.providers;
        const pathOf = (id: ProviderId): string | null => {
          const set = cliPaths?.[id];
          return set !== undefined ? set : (providerSetting(own, id)?.cliPath ?? null);
        };
        // One off the board's list keeps its path here, switched off, so adding it later runs the same CLI.
        const unlisted = ProviderId.options.flatMap((id) => {
          const cliPath = pathOf(id);
          if (!cliPath || listed.some((p) => p.id === id)) return [];
          // The settings drop a new entry of a provider that isn't offered, which would read as a change every time.
          return providerOffered(id) || providerSetting(own, id) ? [{ id, enabled: false, cliPath }] : [];
        });
        input.providers = [...listed.map((p) => ({ ...p, cliPath: pathOf(p.id) })), ...unlisted];
      }
      const changed = Object.entries(input).some(
        ([key, value]) => JSON.stringify(value) !== JSON.stringify(own[key as keyof AppSettings]),
      );
      if (changed) s.settings.update(input);
    },
  };
}
