import { homedir } from "node:os";
import {
  SailRun,
  MACHINE_OPERATION_KIND,
  MAX_OPERATION_TIMEOUT_MS,
  MachineJobRequest,
  MachineOperationRequest,
  MachineProjectJobKind,
  MachineProjectJobRequest,
  BOARD_RESTARTED_ERROR,
  UpdateSettingsInput,
  BRAND,
  implementingThread,
  taskLabel,
  type AppSettings,
  type AgentSessionRef,
  type T3ThreadRef,
  type Project,
  type MachineJobState,
  type MachineT3Status,
  type ProvidersStatus,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import { needsHeadless } from "../../sail/runner.ts";
import { effectiveRunner, readRunnerOptions } from "../../sail/runnerOptions.ts";
import type { Runner, RunnerRequest, RunPatch } from "../../sail/types.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunScript, ScriptRequest } from "../scriptRunner.ts";
import type { T3Integration } from "../t3.ts";
import type { RunShell, ShellRequest } from "../shellCommand.ts";
import { redact } from "../claudeTranscript.ts";
import type { RunToolScope } from "../../mcp/runTokens.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";
import type { Checkouts } from "./checkouts.ts";
import type { JobHandler, MachineJobs } from "./jobs.ts";
import { operationExec, type MachineOperation } from "./operations.ts";

// What a runner does for its board on a task it holds (docs/features/fleet.md#work-on-the-machine): a
// run with the same runner code a board uses (in this machine's own T3 Code or headless), and a custom automation's
// command or script, in this machine's own checkout and as its own user.

type ThreadLinkOf = Extract<TaskLink, { kind: "t3_thread" }>;

/**
 * The board's settings a machine works by, since its own were never set by anyone: whether a move to Review opens a
 * round, how many rounds, the board's reviewer and its budget, and which model each operation runs on. Everything
 * about the machine itself (where its CLIs are, its name, its terminal) stays its own.
 */
export const MACHINE_SETTING_KEYS = [
  "autoReview",
  "reviewMaxRounds",
  "headlessReviewEnabled",
  "headlessReviewBudgetUsd",
  "reviewSkill",
  "operationModels",
  "modelTiers",
  "modelProfiles",
  "providers",
  "ticketSystems",
] as const satisfies ReadonlyArray<keyof AppSettings & keyof UpdateSettingsInput>;

/** What a board sends a machine of its settings. A review skill kept in a file here isn't on the machine: it keeps its own. */
export function machineSettingsOf(settings: AppSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of MACHINE_SETTING_KEYS) {
    if (key === "reviewSkill" && settings.reviewSkill.source !== "builtin") continue;
    out[key] = settings[key];
  }
  return out;
}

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
    case "not-running":
      return status.detail ? `T3 Code isn't answering there (${status.detail})` : "T3 Code isn't running there";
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
  /** A board's own runner: it shares that board's T3 Code and has no Projects card to add a project from. */
  hosted?: boolean;
  /**
   * Why an agent in a T3 Code thread here couldn't reach this runner's MCP server, or null when it can. The thread
   * gets only the servers the user's CLI config names, unlike a headless run, which is given this runner's; without
   * one, it couldn't read its task. Left out on a board's own runner, whose board passes such calls on to it.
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
      return deps.hosted
        ? `its T3 Code has no project for ${project.title}`
        : `its T3 Code has no project for ${project.title}; add it under Settings › Fleet, in its Projects`;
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
 * with no machine is in it when it is in the environment T3 Code reports now (a board's own runner shares that
 * board's T3 Code, whose threads name no machine).
 */
export const isOwnThread = (link: ThreadLinkOf, machineId: string, environmentId: string | null): boolean =>
  link.ref.machine
    ? link.ref.machine.id === machineId && (environmentId === null || link.ref.environmentId === environmentId)
    : environmentId !== null && link.ref.environmentId === environmentId;

/** Adds a note above whatever detail a run records, as the run's first line. */
const withNote = <P extends { detail?: string | null | undefined }>(note: string, patch: P): P =>
  patch.detail !== undefined ? { ...patch, detail: [note, patch.detail].filter(Boolean).join("\n") } : patch;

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
      const configured = readRunnerOptions(request.options, s.sail.engine().agentDefaults).runner;
      // The task's own pick for the run's operation over the board's runner, as the runner here applies it.
      const runner = effectiveRunner(configured, task, request.operation);
      // A terminal run is the board's to open: here it runs headless, as the board sends it.
      const wantsT3 = task !== null && runner !== "headless" && runner !== "terminal" && !needsHeadless(request);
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
      const blocker = task && wantsT3 ? await deps.t3Blocker(task) : null;
      const keep = wantsT3 && !blocker;
      if (wantsT3 && blocker) notes.push(`Ran headless on ${name}: ${blocker}.`);
      // The runner as decided here, the task's pick included: a T3 Code pick over a headless automation stays T3.
      const sent = asRunnerRequest(keep ? { ...request, options: { ...request.options, runner } } : request, keep);
      if (notes.length === 0) return deps.local.start(sent, update);
      const note = notes.join("\n");
      update({ detail: note });
      const result = await deps.local.start(sent, (patch) => update(withNote(note, patch)));
      return withNote(note, result);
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

/** The update of a `project-run` job that carries its agent's session, for the server to link on the run's task. */
export const SESSION_UPDATE = "agentSession";
/** The same for the T3 Code thread a run of a carried task started here. */
export const THREAD_UPDATE = "t3Thread";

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
   * Starts a job the board sent: work on a held task, or an operation without one. Throws VALIDATION for one this
   * version can't do (or arguments it can't take), CONFLICT for a task not held here or a project with no checkout.
   */
  start(request: unknown): MachineJobState;
  /**
   * A job's state, `after` an update and waiting up to `wait` ms as `MachineJobs.read`. A run's job this machine no
   * longer has in memory (it restarted, or forgot it) is answered from its record of the run: how it ended, or that
   * it never came (`started: false`).
   */
  read(id: string, after: number, wait: number): Promise<MachineJobState>;
  /** Takes the board's settings as this machine's own, keeping where its own CLIs are. */
  applySettings(settings: Record<string, unknown>): void;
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
  /** A board's own runner, which clones projects itself; left out where the user chooses each folder (ADR 0019). */
  clones?: Checkouts;
  /** Makes a carried task's epic integration branch on origin when it isn't there yet, before its run starts. */
  ensureEpicBranch?: (task: TaskSummary) => Promise<void>;
  log?: Logger;
}): RunnerWork {
  const log = deps.log ?? console;
  const operations = new Map(deps.operations.map((op) => [op.spec.id, op]));
  const machineName = () => deps.services().settings.get().machineName;

  /** The folder an operation runs in: home, or this machine's checkout of one of the board's projects. */
  const operationCwd = (target: MachineOperationRequest["target"]): string => {
    if (target.scope === "machine") return (deps.home ?? homedir)();
    const project = deps.services().workingCopies.projectFor({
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
  const startOperation = (raw: unknown): MachineJobState => {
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
    const cwd = operationCwd(request.target);
    const timeoutMs = Math.min(request.timeoutMs, spec.timeoutMs, MAX_OPERATION_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const handler: JobHandler<MachineOperationRequest> = async (_job, update, signal) => {
      try {
        return await operation.run({
          args: args.data,
          cwd,
          signal,
          update,
          exec: operationExec(cwd, signal, deadline),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        // What an operation fails with may quote what a program printed.
        throw new Error(redact(messageOf(error)), { cause: error });
      }
    };
    return deps.jobs.start(request, logged(`operation ${spec.id} (job ${request.id})`, handler), {
      timeoutMs,
      cancellable: true,
    });
  };

  /** A job's handler that says when the board's job came and how it ended, by its kind, id and task only. */
  const logged =
    <R extends MachineJobRequest | MachineOperationRequest | MachineProjectJobRequest>(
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

  /** The folder a held task's commands run in: this machine's checkout of its project. */
  const checkoutOf = (taskId: string): string => {
    const s = deps.services();
    const task = s.tasks.summary(taskId);
    const project = s.projects.get(task.projectId);
    if (!project.workspaceRoot) {
      throw new Error(`${project.title} has no repository on this machine to run that in`);
    }
    return project.workspaceRoot;
  };

  const run: JobHandler<MachineJobRequest> = async (job, update) => {
    const s = deps.services();
    const sent = RunParams.parse(job.params).request as unknown as RunnerRequest;
    const task = s.tasks.summary(job.taskId);
    // It works in this machine's checkout, not the board's folder the board's run named when it started there.
    const checkoutPath = s.projects.get(task.projectId).workspaceRoot;
    // The board's run, kept here so this machine counts it, finds its session and cleans up its worktree.
    const adopted = s.sail.adopt({ ...sent.run, taskId: task.id, checkoutPath }, task.projectId);
    const record = (patch: RunPatch) => {
      try {
        s.sail.update(adopted.id, patch);
      } catch (error) {
        log.warn(`[fleet] couldn't record run ${adopted.id}: ${messageOf(error)}`);
      }
      if (patch.sessionId) sessionId = patch.sessionId;
      update(patch);
    };
    let sessionId: string | null = null;
    // The board's copy of the run says the same.
    update({ checkoutPath });
    const ended = () => {
      if (sessionId) deps.runEnded?.(sessionId);
    };
    try {
      // The runner given is the machine's (`createMachineRunner`), which starts it as every run here starts.
      const result = await deps.runner.start({ ...sent, run: adopted, kind: "start" }, record);
      const { result: _text, output: _output, ...patch } = result;
      s.sail.settle(adopted.id, "succeeded", patch);
      sessionId = result.sessionId ?? sessionId;
      ended();
      return result;
    } catch (error) {
      s.sail.settle(adopted.id, "failed", { error: messageOf(error) });
      ended();
      throw error;
    }
  };

  const shell: JobHandler<MachineJobRequest> = (job, _update, signal) => {
    const { request } = ShellParams.parse(job.params);
    return deps.runShell({
      ...request,
      cwd: checkoutOf(job.taskId),
      taskId: job.taskId,
      signal,
    } satisfies ShellRequest);
  };

  const script: JobHandler<MachineJobRequest> = (job, _update, signal) => {
    const { request } = ScriptParams.parse(job.params);
    return deps.runScript({
      ...request,
      cwd: checkoutOf(job.taskId),
      taskId: job.taskId,
      signal,
    } as ScriptRequest);
  };

  const handlers: Record<string, JobHandler<MachineJobRequest>> = { run, shell, script };

  /**
   * This machine's project for work a cloud server sent it with no held task (ADR 0032). One with a repository must be
   * set up here first, or is null where this machine clones it itself; one without works in the folder the board keys it
   * by here, or in a project of its own with no folder, as a task of it would.
   */
  const sentProject = (copied: MachineProjectJobRequest["project"]): Project | null => {
    const { workingCopies } = deps.services();
    if (copied.remote === null) return workingCopies.folderProject(copied);
    const known = workingCopies.projectFor(copied);
    if (known?.workspaceRoot) return known;
    if (deps.clones) return null;
    throw new AppError(
      "CONFLICT",
      `${copied.title} isn't set up on ${machineName()}, so nothing runs for it here: choose its folder under Settings › Fleet`,
    );
  };

  /** The project cloned here for the work, as a hand-over of one of its tasks would. */
  const cloneOf = async (clones: Checkouts, copied: MachineProjectJobRequest["project"]): Promise<Project> => {
    const startedAt = Date.now();
    const folder = await clones.ensure(copied);
    const { workingCopies, projects, runnerSail } = deps.services();
    // Looked up after the clone: other work that waited for the same one may have made the project.
    const known = workingCopies.projectFor(copied);
    if (known?.workspaceRoot) return known;
    const project = known
      ? projects.update(known.id, { workspaceRoot: folder })
      : workingCopies.adoptProject(copied, folder);
    // New here, so it gets the board's Sail switches for it now.
    runnerSail.reapply();
    logInfo(log, "fleet", `${copied.title} is new here, at ${folder} (${elapsed(Date.now() - startedAt)})`);
    return project;
  };

  const projectHandlers = (project: Project): Record<MachineProjectJobKind, JobHandler<MachineProjectJobRequest>> => {
    const folder = (): string => {
      if (project.workspaceRoot) return project.workspaceRoot;
      throw new Error(`${project.title} has no repository on this machine to run that in`);
    };
    return {
      "project-run": async (job, update) => {
        const s = deps.services();
        const sent = RunParams.parse(job.params).request as unknown as RunnerRequest;
        // The task Cortex sent with the run, in this machine's project for it: there is no copy of it here.
        const task = sent.carriedTask ? { ...sent.carriedTask, projectId: project.id } : null;
        const checkoutPath = project.workspaceRoot;
        // The server's run, kept here so this machine counts it, can tell how it ended and cleans up its worktree.
        const adopted = s.sail.adopt({ ...sent.run, taskId: null, checkoutPath }, project.id);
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
          if (task) await deps.ensureEpicBranch?.(task);
          const request = asRunnerRequest(
            {
              ...sent,
              run: adopted,
              // The folder is this machine's, for a run that is told of one; the server has none.
              ...(sent.repo === undefined ? {} : { repo: project.workspaceRoot }),
              ...(sent.runTools ? { runTools: toolsHere(sent.runTools, project.id) } : {}),
              ...(task
                ? {
                    carriedTask: task,
                    onSession: (session: AgentSessionRef) => update({ [SESSION_UPDATE]: session }),
                    onThread: (thread: T3ThreadRef) => update({ [THREAD_UPDATE]: thread }),
                  }
                : {}),
              // With its task, the machine's runner picks T3 Code or headless as for any task (createMachineRunner).
            },
            task !== null,
          );
          const result = await deps.runner.start(request, record);
          const { result: _text, output: _output, ...patch } = result;
          s.sail.settle(adopted.id, "succeeded", patch);
          return result;
        } catch (error) {
          s.sail.settle(adopted.id, "failed", { error: messageOf(error) });
          throw error;
        }
      },
      "project-shell": (job, _update, signal) => {
        const { request } = ShellParams.parse(job.params);
        return deps.runShell({ ...request, cwd: folder(), signal });
      },
      "project-script": (job, _update, signal) => {
        const { request } = ScriptParams.parse(job.params);
        return deps.runScript({ ...request, cwd: folder(), signal } as ScriptRequest);
      },
    };
  };

  const startInProject = (raw: unknown): MachineJobState => {
    const request = MachineProjectJobRequest.parse(raw);
    const project = sentProject(request.project);
    // Cloned inside the job: it can take minutes, and the server waits only seconds for a job to start.
    const handler: JobHandler<MachineProjectJobRequest> = async (job, update, signal) => {
      const here = project ?? (await cloneOf(deps.clones!, request.project));
      return projectHandlers(here)[request.kind](job, update, signal);
    };
    const { title } = project ?? request.project;
    return deps.jobs.start(request, logged(`${request.kind} job ${request.id} in ${title}`, handler));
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
    start(raw) {
      // A task-less job has no task to be held: it is checked against the operations instead.
      if ((raw as { kind?: unknown } | null)?.kind === MACHINE_OPERATION_KIND) return startOperation(raw);
      if (MachineProjectJobKind.safeParse((raw as { kind?: unknown } | null)?.kind).success) return startInProject(raw);
      const request = MachineJobRequest.parse(raw);
      const handler = handlers[request.kind];
      if (!handler) {
        throw new AppError("VALIDATION", `This machine's version can't do "${request.kind}"; update it`);
      }
      const s = deps.services();
      let label = "That task";
      try {
        label = taskLabel(s.tasks.summary(request.taskId));
      } catch {
        // Not a task this machine has at all.
      }
      if (s.workingCopies.role(request.taskId) !== "held") {
        throw new AppError("CONFLICT", `${label} isn't held by this machine, so nothing runs for it here`);
      }
      return deps.jobs.start(request, logged(`${request.kind} job ${request.id} for ${label}`, handler));
    },

    async read(id, after, wait) {
      const state = await deps.jobs.read(id, after, wait);
      return state.state === "unknown" ? fromRecord(id, after) : state;
    },

    applySettings(settings) {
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
        // Which providers are on is the board's; where each CLI is on this machine is its own.
        input.providers = input.providers.map((p) => ({
          ...p,
          cliPath: own.providers.find((o) => o.id === p.id)?.cliPath ?? null,
        }));
      }
      const changed = Object.entries(input).some(
        ([key, value]) => JSON.stringify(value) !== JSON.stringify(own[key as keyof AppSettings]),
      );
      if (changed) s.settings.update(input);
    },
  };
}
