import { homedir } from "node:os";
import {
  AutopilotRun,
  MACHINE_OPERATION_KIND,
  MAX_OPERATION_TIMEOUT_MS,
  MachineJobRequest,
  MachineOperationRequest,
  BOARD_RESTARTED_ERROR,
  UpdateSettingsInput,
  taskLabel,
  type AppSettings,
  type MachineJobState,
} from "@repo/contracts";
import { z } from "zod";
import type { Runner, RunnerRequest, RunPatch } from "../../autopilot/types.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunScript, ScriptRequest } from "../scriptRunner.ts";
import type { RunShell, ShellRequest } from "../shellCommand.ts";
import { redact } from "../claudeTranscript.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";
import type { JobHandler, MachineJobs } from "./jobs.ts";
import { operationExec, type MachineOperation } from "./operations.ts";

// What a runner does for its board on a task it holds (docs/features/remote-machines.md#work-on-the-machine): a
// headless run with the same runner code a board uses, and a custom automation's command or script, in this
// machine's own checkout and as its own user.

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
 * A run as a runner does it, whoever asked: headless, since a T3 thread is the board's machine's, and from origin's
 * copy of its base, since only what was pushed is here. A nudge goes into a T3 thread, which no runner has.
 */
export function asRunnerRequest(request: RunnerRequest): RunnerRequest {
  if (request.kind === "nudge")
    throw new Error("A nudge goes into a T3 Code thread, and T3 Code threads don't run on a machine");
  return {
    ...request,
    kind: "start",
    options: { ...request.options, runner: "headless" },
    workspace: { ...request.workspace, fromOrigin: true },
  };
}

const RunParams = z.object({
  request: z.looseObject({
    run: AutopilotRun,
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
  runner: Runner;
  /** A run ended, with the session it had: its link's state is read again at once. */
  runEnded?: (sessionId: string) => void;
  runShell: RunShell;
  runScript: RunScript;
  /** The operations a task-less job may name. */
  operations: readonly MachineOperation[];
  /** Where a machine-wide operation runs: the user's home folder. */
  home?: () => string;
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
    <R extends MachineJobRequest | MachineOperationRequest>(label: string, handler: JobHandler<R>): JobHandler<R> =>
    async (job, update, signal) => {
      const startedAt = Date.now();
      logInfo(log, "machines", `${label}: started for the board`);
      try {
        const result = await handler(job, update, signal);
        logInfo(log, "machines", `${label}: done after ${elapsed(Date.now() - startedAt)}`);
        return result;
      } catch (error) {
        const how = signal.aborted ? "cancelled" : `failed: ${messageOf(error).slice(0, 200)}`;
        logInfo(log, "machines", `${label}: ${how} after ${elapsed(Date.now() - startedAt)}`);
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
    const adopted = s.autopilot.adopt({ ...sent.run, taskId: task.id, checkoutPath }, task.projectId);
    const record = (patch: RunPatch) => {
      try {
        s.autopilot.update(adopted.id, patch);
      } catch (error) {
        log.warn(`[machines] couldn't record run ${adopted.id}: ${messageOf(error)}`);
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
      const result = await deps.runner.start(asRunnerRequest({ ...sent, run: adopted, kind: "start" }), record);
      const { result: _text, output: _output, ...patch } = result;
      s.autopilot.settle(adopted.id, "succeeded", patch);
      sessionId = result.sessionId ?? sessionId;
      ended();
      return result;
    } catch (error) {
      s.autopilot.settle(adopted.id, "failed", { error: messageOf(error) });
      ended();
      throw error;
    }
  };

  const shell: JobHandler<MachineJobRequest> = (job) => {
    const { request } = ShellParams.parse(job.params);
    return deps.runShell({ ...request, cwd: checkoutOf(job.taskId), taskId: job.taskId } satisfies ShellRequest);
  };

  const script: JobHandler<MachineJobRequest> = (job) => {
    const { request } = ScriptParams.parse(job.params);
    return deps.runScript({
      ...request,
      cwd: checkoutOf(job.taskId),
      taskId: job.taskId,
    } as ScriptRequest);
  };

  const handlers: Record<string, JobHandler<MachineJobRequest>> = { run, shell, script };

  /** A run's job as its record here tells it, for one no longer in memory. */
  const fromRecord = (id: string, after: number): MachineJobState => {
    const s = deps.services();
    const row = s.autopilot.adopted(id);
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
