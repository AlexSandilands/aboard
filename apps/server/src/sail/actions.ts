import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  taskNumberValue,
  taskLabel,
  SAIL_ACTOR,
  implementingThread,
  sailSessionName,
  BRAND,
  describeResolution,
  describeRunModel,
  harnessCliSetting,
  taskChoiceModel,
  taskOperationChoice,
  resolveOperationChoice,
  isRequestShapeId,
  requestShapeMismatch,
  resolveOperationModel,
  runModelRecord,
  runNeeds,
  userMcpProviders,
  userMcpServers,
  mcpServersIn,
  mcpTryOrder,
  type RunShape,
  type UserMcp,
  type T3ModelBinding,
  type AgentHarness,
  type AppSettings,
  type OperationSettings,
  type ResolvedModel,
  type TaskSummary,
  type T3ThreadRef,
  taskTarget,
  type TargetSource,
} from "@repo/contracts";
import { defaultRunGit, type RunGit } from "../integrations/backup/backup.ts";
import { notInstalled } from "../integrations/agents/userMcp.ts";
import { isPlainFolder } from "../services/projects.ts";
import { messageOf } from "../integrations/util.ts";
import {
  type AgentArgsInput,
  type AgentOutcome,
  type HeadlessDriver,
  type RunAgent,
} from "../integrations/agents/headlessAgent.ts";
import { headlessDriverFor } from "../integrations/agents/headlessDrivers.ts";
import {
  createHeadlessExecutor,
  type HeadlessExecutor,
  type RunToolsMinter,
} from "../integrations/agents/headlessExecutor.ts";
import {
  isT3Unavailable,
  t3Unavailable,
  type T3Integration,
  type ThreadLink,
  type ThreadWorkspace,
  type TaskThreadInput,
} from "../integrations/t3/t3.ts";
import type { Logger } from "../integrations/util.ts";
import type { Services } from "../services/types.ts";
import {
  armPushGuard,
  checkPushGuard,
  guardLostNote,
  GUARD_REPLACED_NOTE,
  installTaskLessGuard,
  probeHooksWithGit,
  type ProbeHooks,
  type PushGuard,
} from "./pushGuard.ts";
import { checkRunPushes, pushCheckNote, pushCheckUnknown, startPushCheck, type PushCheckStart } from "./pushCheck.ts";
import { createRepoGate, gateFetches, retryLockedGit, type RepoGate } from "./repoGate.ts";
import { effectiveRunner, readRunnerOptions, type RunnerOptions } from "./runnerOptions.ts";
import {
  MachineWaitError,
  RunAbandonedError,
  WorktreeHeadError,
  type Runner,
  type RunnerRequest,
  type RunnerResult,
  type RunPatch,
} from "./types.ts";
import { createWorktree, defaultBranchOf, folderKey, removeWorktree, type Worktree } from "./worktrees.ts";

// Carries out Sail's agent actions (docs/features/sail.md#runners): a new T3 Code thread, a nudge into
// the task's live thread, or `claude -p` (or another CLI's headless mode) in a worktree of its own.

/** The T3 command id of a run's launch or nudge: T3 de-duplicates by it, so a retry never starts a second thread. */
export const runCommandId = (runId: string) => `sail-${runId}`;

/** The fields of a run's task its model is resolved against. */
type RunTask = Pick<TaskSummary, "labels" | "suggestedModel" | "operationModels">;

/**
 * What a run resolves its model against: the task's own choice for the operation (`operationModels`), the automation's
 * choices, config first, and the task's own model.
 */
/** What decides whether a run can only be headless (`needsHeadless`). */
type HeadlessNeeds = Pick<RunnerRequest, "access" | "tools" | "outputSchema" | "runTools">;

const runContext = (
  request: Pick<RunnerRequest, "operation" | "modelChoice" | "mcpProvider"> & HeadlessNeeds,
  options: RunnerOptions,
  task: RunTask | null,
) => ({
  task: task ? { labels: task.labels, suggestedModel: task.suggestedModel } : null,
  // A run that must be headless keeps the automation's model too: the task's pick was made for its ordinary runs, and
  // its provider may not be able to do what this one needs.
  taskOverride: needsHeadless(request) ? null : taskChoiceModel(taskOperationChoice(task, request.operation)),
  automation: [options.modelChoice, request.modelChoice],
  ...(request.mcpProvider ? { mcpProvider: { provider: request.mcpProvider, where: "set on this automation" } } : {}),
});

/**
 * The driver, model and note of a headless run: the provider and model resolveOperationModel picks for the run's
 * operation, among the providers that can do what this run needs. When none can, the run fails with the reason; it
 * never quietly runs on something else.
 */
export function headlessRun(
  request: Pick<RunnerRequest, "operation" | "modelChoice" | "shape" | "mcpProvider"> & HeadlessNeeds,
  options: RunnerOptions,
  task: RunTask | null,
  settings: OperationSettings,
  needs: RunShape,
  driverFor: (harness: AgentHarness) => HeadlessDriver = headlessDriverFor,
  userMcp?: UserMcp,
): { driver: HeadlessDriver; resolved: ResolvedModel; note: string } {
  // A newer board may send a machine a shape this version doesn't have.
  const shape: string | undefined = request.shape;
  if (shape && !isRequestShapeId(shape))
    throw new Error(`This version doesn't know the request shape "${shape}"; update it`);
  const mismatch = request.shape ? requestShapeMismatch(request.shape, request.operation, needs) : null;
  if (mismatch) {
    throw new Error(`This request doesn't match its request shape ${request.shape} in REQUEST_SHAPES: ${mismatch}`);
  }
  const resolved = resolveOperationModel(
    request.operation,
    { ...runContext(request, options, task), needs: runNeeds(needs), userMcp },
    settings,
  );
  if (!resolved.ok) throw new Error(resolved.reason);
  const note = [resolved.note, describeResolution(resolved)].filter(Boolean).join("\n");
  return { driver: driverFor(resolved.provider), resolved, note };
}

/**
 * Whether a run can only be headless, whatever its automation's runner: a T3 thread can't be held to read-only, given
 * tools (its own or the board's run tools) or asked for structured output.
 */
export const needsHeadless = (request: HeadlessNeeds): boolean =>
  (request.access ?? "edit") !== "edit" ||
  (request.tools?.length ?? 0) > 0 ||
  Boolean(request.outputSchema) ||
  Boolean(request.runTools);

/** Whether T3 Code can take a run now: detected, with a token that works. */
const t3Ready = (status: ReturnType<T3Integration["status"]>) => status.detected && status.liveStatus === "ok";

/** How long a run waits for T3 Code to come up (a restart of the board or of T3) before it fails. */
export const T3_HOLD_MS = 10 * 60_000;
/** How often a held run looks at T3 Code again. */
export const T3_RETRY_MS = 15_000;

/**
 * How long a T3 launch holds its repository's gate while T3 prepares the thread's workspace (its worktree starts with
 * a `git fetch`). Past it the gate is released and the run goes on as if the workspace were ready.
 */
export const T3_PREPARE_MS = 3 * 60_000;

/** How often a launch looks at whether T3 has prepared the workspace. */
export const T3_PREPARE_POLL_MS = 2_000;

/** The wait for T3 Code of one start: when it ends, set by the first failure. */
interface Hold {
  deadline?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const SAFETY = (defaultBranch: string | null, prBase?: string | null) =>
  `Never force-push, never push to ${defaultBranch ? `\`${defaultBranch}\`` : "the default branch"}` +
  `${prBase && prBase !== defaultBranch ? ` or \`${prBase}\`` : ""} and never merge a pull request; ` +
  "fix conflicts with a merge, not a rebase.";

/**
 * The branch a run may not push to besides the default one: what its pull request goes into, or for a run on a pull
 * request's own branch, where that task's work goes.
 */
const baseToGuard = (workspace: RunnerRequest["workspace"], task: TaskSummary): string | null => {
  if (!workspace?.branch) return workspace?.prBase ?? null;
  const { branch } = taskTarget(task);
  return branch === workspace.branch ? null : branch;
};

/** Where the agent's pull request goes when a branch was named for it: the task's target (`taskTarget`), or its epic's. */
const prBaseNote = (prBase: string | null | undefined, source: TargetSource) =>
  prBase && source !== "epic"
    ? ` Open your pull request against \`${prBase}\`, ${source === "project" ? "which this project's work goes into" : "the task's target branch"} (\`gh pr create --base ${prBase}\`).`
    : prBase
      ? ` Open your pull request against \`${prBase}\`, the epic's integration branch (\`gh pr create --base ${prBase}\`), not the default branch; Sail merges it there once it is reviewed and green.`
      : "";

/** Adds lines to what a run's detail says so far, with the rest of a patch in the same update. */
type AddDetail = (notes: readonly string[], patch?: RunPatch) => void;

/** What a headless agent is told about where it works and how its work leaves the worktree. */
export function headlessWorkspaceNote(
  worktree: Worktree,
  readOnly: boolean,
  prBase?: string | null,
  source: TargetSource = "epic",
  guarded: string | null | undefined = prBase,
): string {
  // The board links this session itself, under the run's name (an agent linking it again would rename it).
  const where = `You are running unattended as ${BRAND.name} Sail, in a git worktree made for this run (${worktree.path}) on branch \`${worktree.branch}\`. Sail tracks this session on the task itself, so don't link it yourself.`;
  if (readOnly) return `${where} Don't edit files, commit or push.`;
  // A repository with no remote has no pull request: the work stays on this branch, in the user's own repository.
  if (worktree.noOrigin) {
    return `${where} The repository has no remote, so there is nothing to push and no pull request: commit your work on \`${worktree.branch}\`, and say in a note on the task that the branch holds it, for the user to merge. ${SAFETY(worktree.defaultBranch)}`;
  }
  const push =
    worktree.pushTo === worktree.branch
      ? `Commit there and push with \`git push -u origin ${worktree.branch}\`.`
      : `Commit there and push to the pull request's branch with \`git push origin HEAD:${worktree.pushTo}\`.`;
  return `${where} ${push}${prBaseNote(prBase, source)} ${SAFETY(worktree.defaultBranch, guarded)}`;
}

/**
 * The same for a run in a project's folder that isn't a git repository (a Cortex project known by its machine and
 * folder): there is no worktree to make, so the agent works in the folder itself.
 */
export function folderWorkspaceNote(folder: string, readOnly: boolean): string {
  const where = `You are running unattended as ${BRAND.name} Sail, in the project's folder (${folder}), which isn't a git repository: there is no branch or pull request, and what you change there is the user's copy. Sail tracks this session on the task itself, so don't link it yourself.`;
  return readOnly ? `${where} Don't edit files.` : `${where} Change only what the task asks for.`;
}

/** The same for a T3 thread, which gets its worktree from T3. */
export function t3WorkspaceNote(
  branch: string | null,
  defaultBranch: string | null,
  prBase?: string | null,
  source: TargetSource = "epic",
  guarded: string | null | undefined = prBase,
): string {
  const push = branch
    ? `Your worktree starts from the pull request's branch \`${branch}\`; push your commits to it with \`git push origin HEAD:${branch}\`. `
    : prBase
      ? `Your worktree starts from \`${prBase}\`.${prBaseNote(prBase, source)} `
      : "";
  return `You were started by ${BRAND.name} Sail. ${push}${SAFETY(defaultBranch, guarded)}`;
}

export function createSailRunner(deps: {
  /**
   * The folders with no git repository a run is working in now, by `folderKey`. A runner that works for several
   * boards has a Sail runner per board, which share one (fleet/runner/stores.ts): one folder is still one folder. Its own when
   * not given.
   */
  plainFolders?: Set<string>;
  services: () => Services;
  t3: Pick<
    T3Integration,
    "status" | "test" | "launchTaskThread" | "sendToThread" | "threadWorkspace" | "retryPreparation"
  > &
    // A runner's: what starts a thread for a task a Cortex sent with the run.
    Partial<Pick<T3Integration, "launchCarriedThread">>;
  /** Where headless runs' worktrees go, under the board's data dir. */
  worktreesDir: string;
  /** How long a run waits for an unreachable T3 Code before failing, and how often it looks again. */
  t3HoldMs?: number;
  t3RetryMs?: number;
  /** How long a launch holds the gate while T3 prepares the workspace, and how often it looks. */
  t3PrepareMs?: number;
  t3PreparePollMs?: number;
  runGit?: RunGit;
  /** The per-repository fetch gate, shared with whatever else fetches in the same checkouts (the engine's actions). */
  gate?: RepoGate;
  /** Runs headless jobs on any driver (built once in integrations/index.ts). */
  executor?: HeadlessExecutor;
  /** Test convenience when `executor` isn't passed: process runner for argv drivers. */
  runAgent?: RunAgent;
  newSessionId?: () => string;
  /**
   * The MCP servers the user set up in a provider's CLI, as it lists them from `cwd`, or null when it can't say
   * (integrations.userMcpServers): a run whose tools name one the chosen provider doesn't list refuses, saying so, before
   * anything starts.
   */
  userMcpServers?: (provider: AgentHarness, cwd: string) => Promise<string[] | null>;
  /** A headless session was just linked to its task, so the board can read its state at once. */
  sessionLinked?: (sessionId: string) => void;
  /** Test convenience when `executor` isn't passed: this server's MCP endpoint and API token (`ownMcp`). */
  boardMcp?: () => { url: string; token: string | null };
  /**
   * On a runner: the machine itself, which a run's session link then names, so its board knows where the session's
   * files are.
   */
  machine?: () => { id: string; name: string } | null;
  /** Test convenience when `executor` isn't passed: mints a run's board-served tools (`/mcp/run`). */
  runTools?: RunToolsMinter;
  /** How the push guard asks the agent's git whether it runs config-based hooks (armPushGuard). */
  probeHooks?: ProbeHooks;
  log?: Logger;
}): Runner {
  // One `git fetch` per repository at a time across T3 launches and headless worktrees. What the user asks for (switching
  // an epic to a branch of its own, a launch from the dialog) doesn't queue behind them: a hold can last minutes. So one
  // of these may still meet one of those, and tries again.
  const gate = deps.gate ?? createRepoGate();
  const runGit = gateFetches(retryLockedGit(deps.runGit ?? defaultRunGit), gate);
  const newSessionId = deps.newSessionId ?? randomUUID;
  const log = deps.log ?? console;
  const executor =
    deps.executor ??
    createHeadlessExecutor({
      ...(deps.runAgent ? { runAgent: deps.runAgent } : {}),
      ...(deps.runTools ? { runTools: deps.runTools } : {}),
      ...(deps.boardMcp ? { boardMcp: deps.boardMcp } : {}),
      log,
    });
  const probeHooks = deps.probeHooks ?? probeHooksWithGit;
  /** Tasks a Cortex sent with their run (`carriedTask`): this machine has no card of theirs to note on. */
  const carried = new WeakSet<TaskSummary>();
  const inPlainFolders = deps.plainFolders ?? new Set<string>();

  /**
   * Something in the worktree wrote over the push guard (a hook installer the agent ran writes into the folder guard),
   * and checkPushGuard put it back: the run is flagged, and the task says why, since its pushes may not have been
   * guarded meanwhile.
   */
  const guardReplaced = (
    task: TaskSummary | null,
    update: (patch: RunPatch) => void,
    addDetail: AddDetail,
    note = GUARD_REPLACED_NOTE,
  ) => flagRun(task, update, addDetail, note);

  /**
   * Flags the run (needsAttention) and notes why on its task. The task's Sail flag is the user's to change. A run
   * with no task has no card to note on, so the note goes in its detail.
   */
  const flagRun = (task: TaskSummary | null, update: (patch: RunPatch) => void, addDetail: AddDetail, note: string) => {
    log.warn(`[sail] ${task ? taskLabel(task) : "a run with no task"}: ${note}`);
    if (!task || carried.has(task)) {
      addDetail([note], { needsAttention: true });
      return;
    }
    update({ needsAttention: true });
    try {
      deps.services().tasks.addNote(task.id, note, SAIL_ACTOR);
    } catch (error) {
      log.warn(`[sail] couldn't note on ${taskLabel(task)} why its run was flagged: ${messageOf(error)}`);
    }
  };

  const holdMs = deps.t3HoldMs ?? T3_HOLD_MS;
  const retryMs = deps.t3RetryMs ?? T3_RETRY_MS;
  const prepareMs = deps.t3PrepareMs ?? T3_PREPARE_MS;
  const preparePollMs = deps.t3PreparePollMs ?? T3_PREPARE_POLL_MS;

  const taskOf = (taskId: string): TaskSummary => deps.services().tasks.summary(taskId);

  /**
   * The checks right before a start (ADR 0048): the machine's start lease first, which may renew or wait out a move;
   * then Start planned's last word (`beforeLaunch`, when `rule`); then the lease again without asking, so neither is
   * stale when the start goes. A last word that fails while the lease no longer holds (its link dropped while it asked)
   * is told as the lease's refusal.
   */
  const lastChecks = async (request: RunnerRequest, rule: boolean): Promise<void> => {
    await request.stillAllowed?.();
    if (rule && request.beforeLaunch) {
      try {
        await request.beforeLaunch();
      } catch (error) {
        request.stillHolds?.();
        throw error;
      }
    }
    request.stillHolds?.();
  };

  /**
   * Runs a T3 action, trying again while T3 Code can't be reached (the board or T3 has just restarted and is not
   * answering yet), for up to `holdMs`. The run stays running meanwhile, so nothing is flagged for what is usually a
   * minute's wait. Anything else T3 says fails at once; a retry of a launch carries the same command id, so T3 never
   * starts two threads. One `hold` can span several actions, so their waits don't add up: its clock starts at the first
   * failure. `stillWanted` is asked after each wait, since the board may have moved on in ten minutes.
   */
  const whileUnavailable = async <T>(action: () => Promise<T>, hold: Hold, stillWanted?: () => boolean): Promise<T> => {
    for (let waiting = false; ; waiting = true) {
      try {
        return await action();
      } catch (error) {
        hold.deadline ??= Date.now() + holdMs;
        if (!isT3Unavailable(error) || Date.now() + retryMs > hold.deadline) throw error;
        if (!waiting) log.warn(`[sail] waiting for T3 Code: ${messageOf(error)}`);
        await sleep(retryMs);
        if (stillWanted && !stillWanted()) throw new RunAbandonedError("it changed while waiting for T3 Code");
      }
    }
  };

  const nudge = async (request: RunnerRequest, task: TaskSummary, update: (patch: RunPatch) => void) => {
    const thread = implementingThread(task);
    if (!thread) throw new Error(`${taskLabel(task)} has no live T3 Code thread to nudge`);
    update({ runner: "t3", threadUrl: thread.url });
    await whileUnavailable(
      async () => {
        // A machine's nudge goes into the thread only under its start lease, on each try (ADR 0048).
        await request.stillAllowed?.();
        // And again as the message goes, after opening T3 Code's connection, which can take a while.
        return deps.t3.sendToThread(
          thread,
          request.prompt,
          runCommandId(request.run.id),
          request.stillAllowed ? { beforeSend: request.stillAllowed } : {},
        );
      },
      {},
      request.stillWanted,
    );
    return { runner: "t3", threadUrl: thread.url, result: null } satisfies RunnerResult;
  };

  /**
   * Waits while T3 prepares a new thread's workspace: the thread once it has a run that is past "preparing", or what
   * was last seen (null when T3 couldn't say) when the wait ran out. After a retry, `before` is the failure that was
   * retried: T3's shell may still show it for a moment, so a failure counts only once the thread has changed since.
   */
  const prepared = async (link: Pick<ThreadLink, "ref">, before?: ThreadWorkspace): Promise<ThreadWorkspace | null> => {
    const deadline = Date.now() + prepareMs;
    let moved = false;
    let last: ThreadWorkspace | null = null;
    for (;;) {
      const workspace = await deps.t3.threadWorkspace(link).catch(() => null);
      if (workspace) last = workspace;
      if (workspace && before) {
        moved ||=
          workspace.runStatus !== "failed" ||
          workspace.updatedAt !== before.updatedAt ||
          workspace.lastError !== before.lastError;
      }
      // No run yet: T3 hasn't started preparing, let alone fetched.
      const ready = workspace && workspace.latestRunId !== null && workspace.runStatus !== "preparing";
      if (ready && (!before || moved)) return workspace;
      if (Date.now() + preparePollMs > deadline) return last;
      await sleep(preparePollMs);
    }
  };

  /**
   * Waits for T3 to prepare the thread's workspace. One that failed (a fetch that lost the race with a fetch the gate
   * doesn't see, say) is prepared again once, in the same thread; a second failure fails the run. That retry is a start
   * of its own (no agent ran on the failed preparation), so it goes only under the machine's start lease
   * (`stillAllowed`, ADR 0048), asked as the command goes.
   */
  const settle = async (
    link: Pick<ThreadLink, "ref">,
    runId: string,
    stillAllowed?: () => Promise<void>,
  ): Promise<void> => {
    const first = await prepared(link);
    if (first?.runStatus !== "failed") return;
    const why = (workspace: ThreadWorkspace) => workspace.lastError ?? "its thread failed";
    if (!first.latestRunId) throw new Error(`T3 Code couldn't start the thread: ${why(first)}`);
    log.warn(`[sail] preparing the T3 workspace again: ${why(first)}`);
    try {
      await deps.t3.retryPreparation(
        link,
        first.latestRunId,
        `${runCommandId(runId)}-retry`,
        stillAllowed ? { beforeSend: stillAllowed } : {},
      );
    } catch (error) {
      if (isT3Unavailable(error) || error instanceof RunAbandonedError) throw error;
      // T3 only prepares again a run whose preparation failed: this thread failed for another reason.
      throw new Error(`T3 Code couldn't start the thread: ${why(first)}`, { cause: error });
    }
    const second = await prepared(link, first);
    if (second?.runStatus === "failed") {
      throw new Error(`T3 Code couldn't prepare the thread's workspace: ${why(second)}`);
    }
  };

  /** The default branch, and a refusal when the run was asked to work on it. */
  const checkBranch = async (repo: string | null, branch: string | null | undefined) => {
    const defaultBranch = repo ? await defaultBranchOf(runGit, repo).catch(() => null) : null;
    if (branch && branch === defaultBranch) {
      throw new Error(`Sail doesn't work on the default branch (${defaultBranch})`);
    }
    return defaultBranch;
  };

  /**
   * The model a T3 run starts on, what it records and what its detail says: the T3 Code model picked on the task, else
   * the model the run's operation resolved to, as T3 runs it.
   */
  const t3Model = (
    request: RunnerRequest,
    task: TaskSummary,
    options: RunnerOptions,
    picked: T3ModelBinding | null,
  ) => {
    if (picked) {
      const said = `Model: ${picked.label} in T3 Code, set on the task.`;
      return {
        launch: { modelSelection: picked.selection },
        record: (ran: boolean) => ({
          provider: "t3-code",
          model: ran ? picked.selection.model : null,
          effort: null,
          source: "task",
        }),
        before: said,
        unavailable: (why: string) => `${said} ${why} T3 Code's default ran.`,
      };
    }
    const model = resolveOperationChoice(
      request.operation,
      runContext(request, options, task),
      deps.services().settings.get(),
    );
    // With nothing chosen and no tier (the light fallback) the launch keeps T3's default, as a launch from the dialog
    // does (resolveSuggestion), so there is no model to speak of.
    const fallback = model.source === "fallback";
    const described = fallback ? null : describeRunModel(model);
    // T3 Code runs a tier's or custom model's T3 model; a model typed for a CLI provider has none.
    const t3Selection = fallback ? null : (model.profile?.setting.t3?.selection.model ?? null);
    // What the run says about its model, and why T3's default ran instead when the model's T3 model couldn't be used.
    const t3Note = (unavailable: string | null) =>
      [
        model.note,
        described && unavailable ? `Model: ${described}. ${unavailable} T3 Code's default ran.` : null,
        described && !unavailable ? `Model: ${described}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    return {
      // The model this run's operation resolved to, whatever picked it: the launch would otherwise resolve it again
      // as a new session (the "launch" operation), on the task's own model. A typed CLI model or
      // the light fallback has no T3 model, so T3's default runs, as the run's detail says.
      launch:
        model.profile && !fallback
          ? { modelChoice: model.profile.tier ? { tier: model.profile.tier } : { profile: model.profile.id } }
          : { defaultModel: true },
      record: (ran: boolean) => ({
        provider: "t3-code",
        model: ran ? t3Selection : null,
        effort: null,
        source: model.source,
      }),
      before: t3Note(
        fallback
          ? null
          : model.explicit
            ? "It is a model for a CLI provider, which T3 Code doesn't run."
            : model.profile && !model.profile.setting.t3
              ? "It has no T3 Code model in Settings → Models."
              : null,
      ),
      unavailable: described ? (why: string) => t3Note(why) : null,
    };
  };

  const startT3 = async (
    request: RunnerRequest,
    task: TaskSummary,
    options: RunnerOptions,
    update: (patch: RunPatch) => void,
    hold: Hold,
  ): Promise<RunnerResult> => {
    const branch = request.workspace?.branch ?? null;
    const prBase = branch ? null : (request.workspace?.prBase ?? null);
    const project = deps.services().projects.get(task.projectId);
    // T3 Code needs a folder or a T3 project to put the thread in; a folderless lane (General) has neither.
    if (!project.workspaceRoot && !project.t3ProjectId) {
      throw new Error(`${project.title} has neither a workspace folder nor a T3 project to start a thread in`);
    }
    const defaultBranch = await checkBranch(project.workspaceRoot, branch);
    const choice = taskOperationChoice(task, request.operation);
    const model = t3Model(request, task, options, choice && "t3" in choice ? choice.t3 : null);
    if (model.before) update({ detail: model.before });
    const launchInput = (): TaskThreadInput => ({
      prompt: `${request.prompt}\n\n${t3WorkspaceNote(branch, defaultBranch, prBase, taskTarget(task).source, baseToGuard(request.workspace, task))}`,
      commandId: runCommandId(request.run.id),
      ...(request.label ? { title: sailSessionName(request.label, task) } : {}),
      work: true,
      ...model.launch,
      // A pull request's branch is on origin, and origin's copy is the one to build on. On a machine
      // (`fromOrigin`) every base is origin's, since only what was pushed is there.
      ...(branch
        ? { baseRef: branch, startFromOrigin: true }
        : prBase
          ? { baseRef: prBase, startFromOrigin: true }
          : request.workspace?.baseRef
            ? {
                baseRef: request.workspace.baseRef,
                ...(request.workspace.fromOrigin ? { startFromOrigin: true } : {}),
              }
            : request.workspace?.fromOrigin
              ? { startFromOrigin: true }
              : {}),
      ...(options.t3Access !== "default" ? { maxRuntimeMode: options.t3Access } : {}),
    });
    // Set once T3 Code has answered the launch with a thread, which is this run's own from then on.
    let launched = false;
    // Whether the start still may (`beforeLaunch`) and the machine's start lease (ADR 0048), asked until T3 Code has
    // answered with a thread. A retry after that re-sends the same command (`runCommandId`), which starts nothing new,
    // and the run is running from then on ("started counts as running"): refusing it would report the run ended while
    // its thread works.
    // Set once a launch call passed its last word, and whether one such call's answer was lost (T3 Code went away
    // before answering): T3 Code may have started that thread, which nothing links.
    let sent = false;
    let answerLost = false;
    const askFirst = async () => {
      if (launched) return;
      await lastChecks(request, true);
    };
    // The last word before T3 Code starts the thread, after its options, branches and images.
    const lastWord =
      request.beforeLaunch || request.stillAllowed
        ? async () => {
            await askFirst();
            sent = true;
          }
        : undefined;
    // A Cortex's task is linked there, not on a copy here: the thread goes back with the run (ADR 0042).
    const launchThread = async (): Promise<{
      url: string;
      ref: T3ThreadRef | null;
      suggestionUnavailable: string | null;
    }> => {
      if (request.carriedTask) {
        if (!deps.t3.launchCarriedThread)
          throw new Error("This server can't start a thread for a task it has no copy of");
        const started = await deps.t3.launchCarriedThread(request.carriedTask, {
          ...launchInput(),
          ...(lastWord ? { beforeLaunch: lastWord } : {}),
        });
        request.onThread?.(started.thread);
        return {
          url: started.url,
          ref: started.thread,
          suggestionUnavailable: started.suggestionUnavailable,
        };
      }
      const started = await deps.t3.launchTaskThread(
        task.id,
        { ...launchInput(), ...(lastWord ? { beforeLaunch: lastWord } : {}) },
        SAIL_ACTOR,
      );
      return {
        url: started.link.url,
        ref: started.link.kind === "t3_thread" ? started.link.ref : null,
        suggestionUnavailable: started.suggestionUnavailable,
      };
    };
    // T3 answers the launch at once and makes the worktree afterwards, starting with a `git fetch` in the project's
    // checkout. Launches in one pass would fetch side by side and all but one fail, so each holds the repository's gate
    // until T3 is past preparing its workspace.
    const launchAndSettle = async () => {
      // Inside the repository's gate and after T3's wait, before T3 Code loads what the launch needs; asked again as
      // its last word (`lastWord`). Not on a retry once a thread is up: that thread is this run's own.
      await askFirst();
      const launch = await launchThread().catch((error: unknown) => {
        if (sent && isT3Unavailable(error)) answerLost = true;
        throw error;
      });
      launched = true;
      // The launch knows best: the model's provider may not be ready, or T3 may no longer offer it.
      update({
        runner: "t3",
        threadUrl: launch.url,
        model: model.record(!launch.suggestionUnavailable),
      });
      if (launch.suggestionUnavailable && model.unavailable) {
        update({ detail: model.unavailable(launch.suggestionUnavailable) });
      }
      if (launch.ref) await settle({ ref: launch.ref }, request.run.id, request.stillAllowed);
      return launch;
    };
    const repo = project.workspaceRoot;
    const launch = await whileUnavailable(
      () => (repo ? gate.run(repo, launchAndSettle) : launchAndSettle()),
      hold,
      // Once its thread is up the run has started: a retry (T3 Code went away while it prepared) asks nothing, not the
      // rule, which would take the run's own thread for another agent's, nor the lease.
      () => launched || (request.stillWanted?.() ?? true),
    ).catch((error: unknown) => {
      // However the run ends after a launch whose answer was lost (refused on the retry, no longer wanted, or T3 Code
      // gone for good), a thread T3 Code started from it is linked to nothing: the run's own summary names the command
      // it can be found by (ADR 0048: the one window a lease can't close).
      if (answerLost && !launched) {
        const lost = `a T3 Code thread may have started from launch ${runCommandId(request.run.id)}, whose answer was lost`;
        log.warn(`[sail] ${taskLabel(task)}: ${lost}, and the run ended: ${messageOf(error)}`);
        if (error instanceof Error) error.message = `${error.message} (${lost})`;
      }
      throw error;
    });
    return { runner: "t3", threadUrl: launch.url, result: null };
  };

  /**
   * Throws when the worktree isn't at `expected`, saying whether the branch merely moved ahead of it, or that the fetch
   * before it failed, which is then why it is behind.
   */
  const checkHead = async (worktree: Worktree, expected: string): Promise<void> => {
    const cwd = worktree.path;
    const head = (await runGit(["rev-parse", "HEAD"], cwd)).stdout.trim();
    if (head === expected) return;
    const moved = (await runGit(["merge-base", "--is-ancestor", expected, head], cwd)).code === 0;
    throw new WorktreeHeadError(
      moved
        ? `The branch moved on: the worktree is at ${head.slice(0, 7)}, past ${expected.slice(0, 7)}`
        : worktree.fetchError
          ? `${worktree.fetchError}. The worktree is at ${head.slice(0, 7)}, not the PR's head ${expected.slice(0, 7)}`
          : `The worktree is at ${head.slice(0, 7)}, not the PR's head ${expected.slice(0, 7)}: is the branch on origin up to date, and is it the PR's repository?`,
      head,
      moved,
    );
  };

  /**
   * Runs the headless agent on the provider and model the run's operation resolves to (headlessRun). A driver that takes a preset session id
   * has it recorded and linked before the run starts; one whose CLI picks its own (Codex) has it linked as soon as its
   * output names it, so the card shows the session while it works.
   */
  const runOnDriver = async (
    request: RunnerRequest,
    task: TaskSummary | null,
    options: RunnerOptions,
    settings: AppSettings,
    where: Pick<AgentArgsInput, "defaultBranch"> & {
      cwd: string;
      prompt: string;
      /** The worktree's push guard, which the agent's git is pointed at (armPushGuard). */
      pushGuard?: PushGuard | null;
      /** The branch on origin the run pushes to, for the push check after the run (checkRunPushes). */
      pushTo?: string;
    },
    /** The run's first patch, which a preset session id joins. */
    started: RunPatch,
    update: (patch: RunPatch) => void,
    link: (harness: AgentHarness, sessionId: string) => void,
  ): Promise<{ outcome: AgentOutcome; sessionId: string | null }> => {
    const access = request.access ?? "edit";
    const shape: RunShape = {
      access,
      outputSchema: request.outputSchema,
      untrusted: request.untrustedInput,
      tools: request.tools,
      runTools: Boolean(request.runTools),
    };
    // The user's own servers, as each provider's CLI lists them from the run's own folder, since a Claude Code run there
    // also loads the project's (its `.mcp.json`).
    const servers = userMcpServers(request.tools ?? [], BRAND.id);
    const lists: Partial<Record<AgentHarness, string[] | null>> = {};
    if (servers.length > 0 && deps.userMcpServers) {
      const { explicit } = resolveOperationChoice(request.operation, runContext(request, options, task), settings);
      const only = request.mcpProvider ?? explicit?.provider;
      // In the order they are picked in, so none is asked past the first that has them.
      const tried = mcpTryOrder(userMcpProviders(settings, runNeeds(shape)), request.mcpReady);
      for (const provider of only ? [only] : tried) {
        lists[provider] = await deps.userMcpServers(provider, where.cwd);
        if (mcpServersIn(lists[provider], servers) === "all") break;
      }
    }
    const plan = headlessRun(request, options, task, settings, shape, (harness) => executor.driverFor(harness), {
      servers,
      lists,
      ready: request.mcpReady,
    });
    const { driver, resolved } = plan;
    // The board never installs a server: one the tools name that the provider picked doesn't list refuses here, with
    // the reason, rather than as the CLI's own config error. A list it couldn't read refuses nothing.
    const installed = lists[driver.harness];
    const missing = installed ? servers.filter((server) => !installed.includes(server)) : [];
    if (missing.length > 0) throw new Error(notInstalled(missing[0]!, driver.harness));
    const preset = driver.capabilities.presetSessionId ? newSessionId() : null;
    let sessionId: string | null = preset;
    update({
      ...started,
      model: runModelRecord(resolved),
      ...(preset ? { sessionId: preset } : {}),
    });
    // Linked as the process is let start where there is a last check before it, which would otherwise take the run's
    // own session for another agent of the task's; at once where there is none.
    let presetLinked = false;
    const linkPreset = () => {
      if (!preset || presetLinked) return;
      presetLinked = true;
      link(driver.harness, preset);
    };
    const checked = request.stillAllowed;
    const beforeStart = checked
      ? async () => {
          await checked();
          linkPreset();
        }
      : undefined;
    if (!beforeStart) linkPreset();
    update({ detail: plan.note });
    // A patch replaces the detail, so each note goes in with the ones before it.
    const said = [plan.note];
    const addDetail: AddDetail = (notes, patch) => {
      said.push(...notes);
      update({ ...patch, detail: said.filter(Boolean).join("\n") });
    };
    const found = (id: string) => {
      if (sessionId) return;
      sessionId = id;
      update({ sessionId: id });
      link(driver.harness, id);
    };
    const guard = where.pushGuard ?? null;
    // Before the agent starts: the guard as written, and the way the agent's own git will run it.
    const armed = guard ? await armPushGuard(guard, probeHooks) : null;
    if (armed?.replaced) guardReplaced(task, update, addDetail);
    // The window the push check reads the clone's reflog in: from just before the agent starts to after it ends.
    let pushStart: PushCheckStart | null = null;
    if (task && where.pushTo && access === "edit") {
      try {
        pushStart = await startPushCheck(runGit, where.cwd, {
          defaultBranch: where.defaultBranch ?? null,
          branch: where.pushTo,
        });
      } catch (error) {
        addDetail([pushCheckUnknown([messageOf(error)])]);
      }
    }
    try {
      const argsInput: AgentArgsInput = {
        access,
        // Ignored by a driver that can't preset one.
        sessionId: preset ?? "",
        model: resolved.model,
        effort: resolved.effort,
        name: sailSessionName(request.label, task),
        defaultBranch: where.defaultBranch,
        ...(request.tools ? { tools: request.tools } : {}),
        ...(request.untrustedInput ? { untrusted: true } : {}),
        ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
      };
      const outcome = await executor.run(driver, {
        cli: harnessCliSetting(settings, driver.harness),
        cwd: where.cwd,
        prompt: where.prompt,
        input: argsInput,
        timeoutMs: options.timeoutMinutes * 60_000,
        ...(armed ? { env: armed.env } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        // Right before the agent's process is created, after its tools and MCP setup (ADR 0048).
        ...(beforeStart ? { beforeStart } : {}),
        onSessionId: found,
        onNote: (note) => addDetail([note]),
        ...(request.runTools ? { runTools: { runId: request.run.id, scope: request.runTools } } : {}),
      });
      if (outcome.costUsd !== null) update({ costUsd: outcome.costUsd });
      // How the driver ran it (a conversation that can't be reopened, tool calls it refused), after the model's note.
      if (outcome.notes?.length) addDetail(outcome.notes);
      // A run whose session keeps a transcript is read from it; one that keeps none is stored from its own output.
      try {
        await deps.services().usage.recordRun({
          harness: driver.harness,
          sessionId: outcome.sessionId ?? sessionId,
          runId: request.run.id,
          taskId: request.run.taskId ?? null,
          purpose: request.run.automation,
          model: typeof resolved.model === "string" ? resolved.model : null,
          usage: outcome.usage,
          costUsd: outcome.costUsd,
          at: new Date().toISOString(),
        });
      } catch (error) {
        log.warn(`[sail] couldn't record the usage of run ${request.run.id}: ${messageOf(error)}`);
      }
      if (!outcome.ok) throw new Error(`${driver.label} stopped: ${outcome.error ?? "unknown error"}`);
      return { outcome, sessionId };
    } finally {
      // However the run ended: a hook installer the agent ran may have written over the folder guard's pre-push.
      if (guard) {
        try {
          if (checkPushGuard(guard, armed?.mode) && !armed?.replaced) guardReplaced(task, update, addDetail);
        } catch (error) {
          // Something took the guard away and it couldn't be put back: as much a reason to look as a replaced one.
          guardReplaced(task, update, addDetail, guardLostNote(messageOf(error)));
        }
      }
      if (pushStart) await checkPushes(where.cwd, pushStart, task, update, addDetail);
    }
  };

  /**
   * After a task's headless run, however it ended: what the clone's reflog says it pushed (checkRunPushes). A push to
   * the default branch or a rewrite of its branch flags the run; one that can't be checked is recorded on the run.
   */
  const checkPushes = async (
    cwd: string,
    start: PushCheckStart,
    task: TaskSummary | null,
    update: (patch: RunPatch) => void,
    addDetail: AddDetail,
  ) => {
    let unknown: string[];
    try {
      const checked = await checkRunPushes(runGit, cwd, start);
      if (checked.flagged.length > 0) flagRun(task, update, addDetail, pushCheckNote(checked.flagged));
      unknown = checked.unknown;
    } catch (error) {
      unknown = [messageOf(error)];
    }
    if (unknown.length === 0) return;
    const note = pushCheckUnknown(unknown);
    log.warn(`[sail] ${task ? taskLabel(task) : "a run with no task"}: ${note}`);
    addDetail([note]);
  };

  const startHeadless = async (
    request: RunnerRequest,
    task: TaskSummary,
    options: RunnerOptions,
    update: (patch: RunPatch) => void,
  ): Promise<RunnerResult> => {
    const s = deps.services();
    const project = s.projects.get(task.projectId);
    const shown = project.workspaceRoot;
    if (!shown) throw new Error(`${project.title} has no workspace folder to make a worktree from`);
    // Read once where the folder leads, and that one answer is judged, locked and worked in: a link to a checkout, or
    // `..` after one, is the checkout, and a link pointed elsewhere during the waits below changes nothing. The board's
    // spelling is only shown. Only where it leads now: a folder that is gone (a link removed, so `alias/..` names
    // nothing) is refused, never taken for the folder its spelling would be without the link.
    let root: string;
    try {
      root = realpathSync.native(shown);
    } catch {
      throw new Error(`The project folder ${shown} doesn't exist`);
    }
    // A folder with no git repository (a Cortex project known by its machine and folder) has no worktree to make: the
    // run works in the folder itself, and records no worktree, so cleanup never removes the user's folder.
    if (isPlainFolder(root)) {
      // One run at a time there: two agents editing the same files, with no git to tell their changes apart, would
      // undo each other's. The next one waits for a later pass (MachineWaitError), as for a machine that is busy. By
      // its key: two boards may name it two ways (a link to it, `..` after one, a trailing slash, another case).
      const key = folderKey(root);
      if (inPlainFolders.has(key)) {
        throw new MachineWaitError(`another of Sail's runs is working in ${shown}, which isn't a git repository`);
      }
      inPlainFolders.add(key);
      try {
        return await runHeadlessIn(request, task, options, update, {
          cwd: root,
          prompt: `${request.prompt}\n\n${folderWorkspaceNote(shown, request.access === "read-only" || request.access === "none")}`,
          defaultBranch: null,
        });
      } finally {
        inPlainFolders.delete(key);
      }
    }
    // Nothing is made for a start the machine may no longer make (ADR 0048), and it is asked again once it is.
    await request.stillAllowed?.();
    const worktree = await createWorktree(runGit, {
      repo: root,
      root: deps.worktreesDir,
      taskNumber: taskNumberValue(task),
      runId: request.run.id,
      baseRef: request.workspace?.prBase || request.workspace?.baseRef,
      prBase: baseToGuard(request.workspace, task),
      baseFromOrigin: Boolean(request.workspace?.prBase) || Boolean(request.workspace?.fromOrigin),
      branch: request.workspace?.branch,
      // A reviewer can't push, so it may read the default branch too.
      readOnly: request.access === "read-only",
      pushGuard: true,
    });
    // Before the agent runs, the run records no worktree, so cleanup would never find this one: a start that ends there
    // removes it, with the branch made for it (the agent never ran, so the branch holds nothing of its own).
    const discard = async () => {
      await removeWorktree(runGit, worktree.path).catch(() => null);
      await runGit(["branch", "-D", worktree.branch], root).catch(() => null);
    };
    // Before the agent costs anything: it must be reading the commit it was asked about.
    if (request.expectHead) {
      try {
        await checkHead(worktree, request.expectHead);
      } catch (error) {
        await discard();
        throw error;
      }
    }
    const readOnly = request.access === "read-only" || request.access === "none";
    return runHeadlessIn(
      request,
      task,
      options,
      update,
      {
        cwd: worktree.path,
        prompt: `${request.prompt}\n\n${headlessWorkspaceNote(worktree, readOnly, request.workspace?.branch ? null : request.workspace?.prBase, taskTarget(task).source, baseToGuard(request.workspace, task))}`,
        defaultBranch: worktree.defaultBranch,
        pushGuard: worktree.pushGuard,
        pushTo: worktree.pushTo,
      },
      worktree.path,
      discard,
    );
  };

  /** A task's headless run in `where.cwd`: a worktree made for it (`worktreePath`), or a plain folder (none). */
  const runHeadlessIn = async (
    request: RunnerRequest,
    task: TaskSummary,
    options: RunnerOptions,
    update: (patch: RunPatch) => void,
    where: Parameters<typeof runOnDriver>[4],
    worktreePath?: string,
    discard?: () => Promise<void>,
  ): Promise<RunnerResult> => {
    // After the worktree is made and every wait (the worktree and its fetch took a while): the last word before the
    // agent starts, and the machine's start lease (ADR 0048).
    try {
      await lastChecks(request, true);
    } catch (error) {
      await discard?.();
      throw error;
    }
    const s = deps.services();
    const machine = deps.machine?.() ?? null;
    /** Whether the agent's process was let start: a refusal right before it removes the worktree, as above. */
    let spawned = false;
    /** Whether those checks refused the process, whatever they failed with: nothing of the agent ran. */
    let refused = false;
    // Right before each process starts, after the provider's setup: whether the start still may (`beforeLaunch`, for
    // the first only: a provider tried after it follows this run's own) and the machine's lease (each, ADR 0048).
    const beforeStart =
      request.beforeLaunch || request.stillAllowed
        ? async () => {
            try {
              await lastChecks(request, !spawned);
            } catch (error) {
              refused = !spawned;
              throw error;
            }
            spawned = true;
          }
        : undefined;
    let ran: Awaited<ReturnType<typeof runOnDriver>>;
    try {
      ran = await runOnDriver(
        { ...request, ...(beforeStart ? { stillAllowed: beforeStart } : {}) },
        task,
        options,
        s.settings.get(),
        where,
        { runner: "headless", ...(worktreePath ? { worktreePath } : {}) },
        update,
        (harness, id) => {
          if (request.carriedTask) {
            request.onSession?.({
              harness,
              sessionId: id,
              cwd: where.cwd,
              ...(machine ? { machine } : {}),
            });
            return;
          }
          try {
            // So the card offers "Open in terminal" to resume the session where it ran.
            s.links.add(
              task.id,
              {
                agentSession: {
                  harness,
                  sessionId: id,
                  cwd: where.cwd,
                  ...(machine ? { machine } : {}),
                },
                label: sailSessionName(request.label, task),
              },
              SAIL_ACTOR,
            );
            deps.sessionLinked?.(id);
          } catch (error) {
            log.warn(`[sail] couldn't link the session of ${taskLabel(task)}: ${messageOf(error)}`);
          }
        },
      );
    } catch (error) {
      // Refused before its first process, by a refusal or by a check that couldn't be made (Cortex unreachable).
      if (refused) await discard?.();
      throw error;
    }
    const { outcome, sessionId } = ran;
    return {
      runner: "headless",
      ...(sessionId ? { sessionId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(outcome.costUsd !== null ? { costUsd: outcome.costUsd } : {}),
      ...(outcome.usage.length > 0 ? { usage: outcome.usage } : {}),
      result: outcome.result,
      ...(request.outputSchema ? { output: outcome.output } : {}),
    };
  };

  /** Removes a task-less run's read-only worktree and its branch. */
  const dropCheckout = async (worktree: Worktree, repo: string) => {
    await runGit(["worktree", "remove", "--force", worktree.path], repo).catch(() => null);
    await runGit(["branch", "-D", worktree.branch], repo).catch(() => null);
  };

  /**
   * A run with no task (Dream, a scheduled agent): headless, in an empty folder of its own that is removed
   * afterwards. An editing run can clone or `git -C` any repository, so it gets the task-less push guard, in a folder
   * of the runner's outside that one (installTaskLessGuard), on every provider; Claude Code also gets its push deny
   * rules, as every run does.
   */
  const startDetached = async (request: RunnerRequest, update: (patch: RunPatch) => void): Promise<RunnerResult> => {
    const options = readRunnerOptions(request.options, deps.services().sail.engine().agentDefaults);
    if (request.kind === "nudge") throw new Error("A run with no task has no thread to nudge");
    if (options.runner === "t3") throw new Error("A run with no task can't run in T3 Code");
    const settings = deps.services().settings.get();
    const defaultBranch = request.repo ? await defaultBranchOf(runGit, request.repo).catch(() => null) : null;
    // A scheduled agent passes `repo` (null when its project has no folder), so it always gets the note.
    const prompt =
      request.repo !== undefined
        ? `${request.prompt}

You are running unattended as ${BRAND.name} Sail, with no task and no worktree, in an empty temporary folder. ${SAFETY(defaultBranch)}`
        : request.prompt;
    let worktree: Worktree | null = null;
    if (request.checkout) {
      if (!request.repo || request.access !== "read-only") {
        throw new Error("A task-less checkout is only for a read-only run with a project folder");
      }
      worktree = await createWorktree(runGit, {
        repo: request.repo,
        root: deps.worktreesDir,
        taskNumber: request.checkout.tag,
        runId: request.run.id,
        branch: request.checkout.branch,
        readOnly: true,
        pushGuard: true,
      });
      if (request.expectHead) {
        try {
          await checkHead(worktree, request.expectHead);
        } catch (error) {
          await dropCheckout(worktree, request.repo);
          throw error;
        }
      }
    }
    const cwd = worktree?.path ?? (await mkdtemp(join(tmpdir(), `${BRAND.id}-run-`)));
    let guardDir: string | null = null;
    try {
      let guard: PushGuard | null = worktree?.pushGuard ?? null;
      if (!worktree && (request.access ?? "edit") === "edit") {
        guardDir = await mkdtemp(join(tmpdir(), `${BRAND.id}-guard-`));
        guard = await installTaskLessGuard(runGit, guardDir);
      }
      // No task to link the session to.
      const { outcome, sessionId } = await runOnDriver(
        request,
        null,
        options,
        settings,
        {
          cwd,
          prompt: worktree ? `${request.prompt}\n\n${headlessWorkspaceNote(worktree, true, null)}` : prompt,
          defaultBranch: worktree?.defaultBranch ?? defaultBranch,
          ...(guard ? { pushGuard: guard } : {}),
        },
        { runner: "headless" },
        update,
        () => {},
      );
      return {
        runner: "headless",
        ...(sessionId ? { sessionId } : {}),
        ...(outcome.costUsd !== null ? { costUsd: outcome.costUsd } : {}),
        ...(outcome.usage.length > 0 ? { usage: outcome.usage } : {}),
        result: outcome.result,
        ...(request.outputSchema ? { output: outcome.output } : {}),
      };
    } finally {
      // A read-only checkout holds nothing of the agent's: it goes with the run.
      if (worktree) await dropCheckout(worktree, request.repo!);
      for (const dir of [worktree ? null : cwd, guardDir]) {
        if (!dir) continue;
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
          log.warn(`[sail] couldn't remove ${dir}: ${messageOf(error)}`);
        });
      }
    }
  };

  return {
    async start(request, update = () => {}) {
      // A Cortex's task comes with its run; this machine keeps no copy of it (ADR 0042).
      if (request.carriedTask) carried.add(request.carriedTask);
      else if (!request.run.taskId) return startDetached(request, update);
      const task = request.carriedTask ?? taskOf(request.run.taskId!);
      if (request.kind === "nudge") return nudge(request, task, update);
      const configured = readRunnerOptions(request.options, deps.services().sail.engine().agentDefaults);
      if (needsHeadless(request)) {
        if (configured.runner === "t3")
          throw new Error("This action needs a headless run, but the automation runs only in T3 Code");
        return startHeadless(request, task, configured, update);
      }
      // The task's own pick for this kind of run says where it goes when it names a place: T3 Code for a T3 Code
      // model, a CLI pick's Runs. Otherwise the automation's runner applies.
      const options = {
        ...configured,
        // A machine's runnerWork has already counted the pick, and may have sent the run headless on purpose.
        runner: request.runnerDecided ? configured.runner : effectiveRunner(configured.runner, task, request.operation),
      };
      // A runner decided elsewhere may still say "terminal" (an older machine): Sail opens no terminal, so it runs headless.
      if (options.runner === "headless" || options.runner === "terminal") {
        return startHeadless(request, task, options, update);
      }
      // T3 Code makes a worktree for every thread, which a folder with no git repository can't give it: Auto runs
      // headless there instead.
      const folder = deps.services().projects.get(task.projectId).workspaceRoot;
      if (folder && isPlainFolder(folder)) {
        if (options.runner === "t3") {
          throw new Error(
            `${folder} isn't a git repository, so T3 Code can't make a worktree there for this automation`,
          );
        }
        return startHeadless(request, task, options, update);
      }
      // One wait for the whole start: the readiness check and the launch share it.
      const hold: Hold = {};
      // The cached status can be a minute stale, and just after a restart it is empty: look at T3 again before
      // choosing, so a run isn't sent headless (or refused) while T3 is up.
      const lookAtT3 = async () => {
        const status = deps.t3.status();
        return t3Ready(status) ? status : deps.t3.test();
      };
      if (options.runner === "t3") {
        // T3 only: a T3 that isn't there is waited for, a T3 that is there but unusable (no token) is not.
        await whileUnavailable(
          async () => {
            const status = await lookAtT3();
            if (t3Ready(status)) return;
            // Detected but its shell isn't answering: T3 mid-start, or a bad token. The launch tells them apart
            // (an unreachable T3 is waited for there, a refusal fails), so let it go on.
            if (status.detected && status.liveStatus === "error") return;
            const reason = "T3 Code isn't connected, and this automation runs only there";
            throw status.detected ? new Error(reason) : t3Unavailable(reason);
          },
          hold,
          request.stillWanted,
        );
        return startT3(request, task, options, update, hold);
      }
      // Auto never falls back once T3 was asked: the thread may have started even when the reply was lost. A T3 that
      // is not ready after a fresh look is not waited for here: Auto exists for people who don't always run it.
      if (t3Ready(await lookAtT3())) return startT3(request, task, options, update, hold);
      return startHeadless(request, task, options, update);
    },
  };
}
