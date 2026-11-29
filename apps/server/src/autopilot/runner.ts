import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  taskNumberValue,
  taskLabel,
  AUTOPILOT_ACTOR,
  implementingThread,
  autopilotSessionName,
  BRAND,
  describeResolution,
  describeRunModel,
  harnessCliSetting,
  resolveOperationChoice,
  resolveOperationModel,
  runModelRecord,
  SELF_LINKING_HARNESSES,
  type AgentHarness,
  type AppSettings,
  type OperationSettings,
  type ResolvedModel,
  type TaskSummary,
} from "@repo/contracts";
import { defaultRunGit, type RunGit } from "../integrations/backup.ts";
import { messageOf } from "../integrations/util.ts";
import {
  boardMcpConfig,
  mcpWaitEnv,
  runToolsMcpConfig,
  runHeadlessAgent,
  type AgentArgsInput,
  type AgentOutcome,
  type HeadlessDriver,
  type RunAgent,
} from "../integrations/headlessAgent.ts";
import {
  driverNeeds,
  driverStdin,
  headlessDriverFor,
  withDriverArgs,
  type DriverNeeds,
} from "../integrations/headlessDrivers.ts";
import {
  isT3Unavailable,
  t3Unavailable,
  type T3Integration,
  type ThreadLink,
  type ThreadWorkspace,
} from "../integrations/t3.ts";
import type { Logger } from "../integrations/util.ts";
import { RUN_TOKEN_ENV, type RunToolScope } from "../mcp/runTokens.ts";
import type { Services } from "../services/types.ts";
import {
  armPushGuard,
  checkPushGuard,
  guardLostNote,
  GUARD_REPLACED_NOTE,
  probeHooksWithGit,
  type ProbeHooks,
  type PushGuard,
} from "./pushGuard.ts";
import { checkRunPushes, pushCheckNote, pushCheckUnknown, startPushCheck, type PushCheckStart } from "./pushCheck.ts";
import { createRepoGate, gateFetches, type RepoGate } from "./repoGate.ts";
import { readRunnerOptions, type RunnerOptions } from "./runnerOptions.ts";
import {
  RunAbandonedError,
  WorktreeHeadError,
  type Runner,
  type RunnerRequest,
  type RunnerResult,
  type RunPatch,
} from "./types.ts";
import { createWorktree, defaultBranchOf, removeWorktree, type Worktree } from "./worktrees.ts";

// Carries out Autopilot's agent actions (docs/features/autopilot.md#runners): a new T3 Code thread, a nudge into
// the task's live thread, or `claude -p` in a worktree of its own.

/** The T3 command id of a run's launch or nudge: T3 de-duplicates by it, so a retry never starts a second thread. */
export const runCommandId = (runId: string) => `autopilot-${runId}`;

/** What a run resolves its model against: its task's own model and the automation's choices, config first. */
const runContext = (
  request: Pick<RunnerRequest, "modelChoice">,
  options: RunnerOptions,
  task: Pick<TaskSummary, "labels" | "suggestedModel"> | null,
) => ({
  task: task ? { labels: task.labels, suggestedModel: task.suggestedModel } : null,
  automation: [options.modelChoice, request.modelChoice],
});

/**
 * The driver, model and note of a headless run: the provider and model resolveOperationModel picks for the run's
 * operation, among the providers that can do what this run needs. When none can, the run fails with the reason; it
 * never quietly runs on something else.
 */
export function headlessRun(
  request: Pick<RunnerRequest, "operation" | "modelChoice">,
  options: RunnerOptions,
  task: Pick<TaskSummary, "labels" | "suggestedModel"> | null,
  settings: OperationSettings,
  needs: DriverNeeds,
): { driver: HeadlessDriver; resolved: ResolvedModel; note: string } {
  const resolved = resolveOperationModel(
    request.operation,
    { ...runContext(request, options, task), needs: driverNeeds(needs) },
    settings,
  );
  if (!resolved.ok) throw new Error(resolved.reason);
  const note = [resolved.note, describeResolution(resolved)].filter(Boolean).join("\n");
  return { driver: headlessDriverFor(resolved.provider), resolved, note };
}

/**
 * Whether a run can only be headless, whatever its automation's runner: a T3 thread can't be held to read-only, given
 * tools (its own or the board's run tools) or asked for structured output.
 */
export const needsHeadless = (request: RunnerRequest): boolean =>
  (request.access ?? "edit") !== "edit" ||
  (request.tools?.length ?? 0) > 0 ||
  (request.deniedTools?.length ?? 0) > 0 ||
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
/** How much longer than its timeout a run's tools stay usable: the run is stopped at its timeout and revokes them. */
const RUN_TOOLS_GRACE_MS = 5 * 60_000;

/** How often a launch looks at whether T3 has prepared the workspace. */
export const T3_PREPARE_POLL_MS = 2_000;

/** The wait for T3 Code of one start: when it ends, set by the first failure. */
interface Hold {
  deadline?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const SAFETY = (defaultBranch: string | null) =>
  `Never force-push, never push to ${defaultBranch ? `\`${defaultBranch}\`` : "the default branch"} and never merge a pull request; ` +
  "fix conflicts with a merge, not a rebase.";

/** Where the agent's pull request goes when it isn't the default branch: an integration epic's branch. */
const prBaseNote = (prBase: string | null | undefined) =>
  prBase
    ? ` Open your pull request against \`${prBase}\`, the epic's integration branch (\`gh pr create --base ${prBase}\`), not the default branch; Autopilot merges it there once it is reviewed and green.`
    : "";

/** What a headless agent is told about where it works and how its work leaves the worktree. */
export function headlessWorkspaceNote(worktree: Worktree, readOnly: boolean, prBase?: string | null): string {
  // The board links this session itself, under the run's name (an agent linking it again would rename it), or, for a
  // harness whose sessions it can't link yet (Antigravity, #251), records its id on the run alone.
  const where = `You are running unattended as ${BRAND.name} Autopilot, in a git worktree made for this run (${worktree.path}) on branch \`${worktree.branch}\`. Autopilot tracks this session on the task itself, so don't link it yourself.`;
  if (readOnly) return `${where} Don't edit files, commit or push.`;
  const push =
    worktree.pushTo === worktree.branch
      ? `Commit there and push with \`git push -u origin ${worktree.branch}\`.`
      : `Commit there and push to the pull request's branch with \`git push origin HEAD:${worktree.pushTo}\`.`;
  return `${where} ${push}${prBaseNote(prBase)} ${SAFETY(worktree.defaultBranch)}`;
}

/** The same for a T3 thread, which gets its worktree from T3. */
export function t3WorkspaceNote(branch: string | null, defaultBranch: string | null, prBase?: string | null): string {
  const push = branch
    ? `Your worktree starts from the pull request's branch \`${branch}\`; push your commits to it with \`git push origin HEAD:${branch}\`. `
    : prBase
      ? `Your worktree starts from \`${prBase}\`.${prBaseNote(prBase)} `
      : "";
  return `You were started by ${BRAND.name} Autopilot. ${push}${SAFETY(defaultBranch)}`;
}

export function createAutopilotRunner(deps: {
  services: () => Services;
  t3: Pick<
    T3Integration,
    "status" | "test" | "launchTaskThread" | "sendToThread" | "threadWorkspace" | "retryPreparation"
  >;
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
  runAgent?: RunAgent;
  newSessionId?: () => string;
  /** A headless session was just linked to its task, so the board can read its state at once. */
  sessionLinked?: (sessionId: string) => void;
  /** This board's MCP endpoint and API token, for a run that gets only the board's server (`boardTools`). */
  boardMcp?: () => { url: string; token: string | null };
  /**
   * On a runner: the machine itself, which a run's session link then names, so its board knows where the session's
   * files are. A task's run also gets this server's own MCP config on top of the user's, since the CLI there may
   * have no registration for it (or one for a board on the same machine).
   */
  machine?: () => { id: string; name: string } | null;
  /**
   * Mints a run's board-served tools (`request.runTools`): the `/mcp/run` URL, the run's token for it, and how to
   * revoke the token when the run ends.
   */
  runTools?: {
    mint: (runId: string, scope: RunToolScope, ttlMs: number) => { url: string; token: string; revoke: () => void };
  };
  /** How the push guard asks the agent's git whether it runs config-based hooks (armPushGuard). */
  probeHooks?: ProbeHooks;
  log?: Logger;
}): Runner {
  // One `git fetch` per repository at a time across T3 launches and headless worktrees. What the user asks for (an epic's
  // branch, a launch from the dialog) doesn't queue behind them: a hold can last minutes.
  const gate = deps.gate ?? createRepoGate();
  const runGit = gateFetches(deps.runGit ?? defaultRunGit, gate);
  const runAgent = deps.runAgent ?? runHeadlessAgent;
  const newSessionId = deps.newSessionId ?? randomUUID;
  const log = deps.log ?? console;
  const probeHooks = deps.probeHooks ?? probeHooksWithGit;

  /**
   * Something in the worktree wrote over the push guard (a hook installer the agent ran writes into the folder guard),
   * and checkPushGuard put it back: the run is flagged, and the task says why, since its pushes may not have been
   * guarded meanwhile.
   */
  const guardReplaced = (task: TaskSummary | null, update: (patch: RunPatch) => void, note = GUARD_REPLACED_NOTE) =>
    flagRun(task, update, note);

  /** Flags the run (needsAttention) and notes why on its task. The task's Autopilot flag is the user's to change. */
  const flagRun = (task: TaskSummary | null, update: (patch: RunPatch) => void, note: string) => {
    log.warn(`[autopilot] ${task ? taskLabel(task) : "a run with no task"}: ${note}`);
    // A run with no task (a read-only checkout) has no card to flag or note on, and can't push anyway.
    if (!task) return;
    update({ needsAttention: true });
    try {
      deps.services().tasks.addNote(task.id, note, AUTOPILOT_ACTOR);
    } catch (error) {
      log.warn(`[autopilot] couldn't note on ${taskLabel(task)} why its run was flagged: ${messageOf(error)}`);
    }
  };

  const holdMs = deps.t3HoldMs ?? T3_HOLD_MS;
  const retryMs = deps.t3RetryMs ?? T3_RETRY_MS;
  const prepareMs = deps.t3PrepareMs ?? T3_PREPARE_MS;
  const preparePollMs = deps.t3PreparePollMs ?? T3_PREPARE_POLL_MS;

  const taskOf = (taskId: string): TaskSummary => deps.services().tasks.summary(taskId);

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
        if (!waiting) log.warn(`[autopilot] waiting for T3 Code: ${messageOf(error)}`);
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
      () => deps.t3.sendToThread(thread, request.prompt, runCommandId(request.run.id)),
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
  const prepared = async (link: ThreadLink, before?: ThreadWorkspace): Promise<ThreadWorkspace | null> => {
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
   * doesn't see, say) is prepared again once, in the same thread; a second failure fails the run.
   */
  const settle = async (link: ThreadLink, runId: string): Promise<void> => {
    const first = await prepared(link);
    if (first?.runStatus !== "failed") return;
    const why = (workspace: ThreadWorkspace) => workspace.lastError ?? "its thread failed";
    if (!first.latestRunId) throw new Error(`T3 Code couldn't start the thread: ${why(first)}`);
    log.warn(`[autopilot] preparing the T3 workspace again: ${why(first)}`);
    try {
      await deps.t3.retryPreparation(link, first.latestRunId, `${runCommandId(runId)}-retry`);
    } catch (error) {
      if (isT3Unavailable(error)) throw error;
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
      throw new Error(`Autopilot doesn't work on the default branch (${defaultBranch})`);
    }
    return defaultBranch;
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
    const defaultBranch = await checkBranch(project.workspaceRoot, branch ?? prBase);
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
    const t3Model = fallback ? null : (model.profile?.setting.t3?.selection.model ?? null);
    const record = (ran: string | null) => ({ provider: "t3-code", model: ran, effort: null, source: model.source });
    // What the run says about its model, and why T3's default ran instead when the model's T3 model couldn't be used.
    const t3Note = (unavailable: string | null) =>
      [
        model.note,
        described && unavailable ? `Model: ${described}. ${unavailable} T3 Code's default ran.` : null,
        described && !unavailable ? `Model: ${described}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    const before = t3Note(
      fallback
        ? null
        : model.explicit
          ? "It is a model for a CLI provider, which T3 Code doesn't run."
          : model.profile && !model.profile.setting.t3
            ? "It has no T3 Code model in Settings → Agents → Models."
            : null,
    );
    if (before) update({ detail: before });
    const launchThread = () =>
      deps.t3.launchTaskThread(
        task.id,
        {
          prompt: `${request.prompt}\n\n${t3WorkspaceNote(branch, defaultBranch, prBase)}`,
          commandId: runCommandId(request.run.id),
          ...(request.label ? { title: autopilotSessionName(request.label, task) } : {}),
          work: true,
          // The model this run's operation resolved to, whatever picked it: the launch would otherwise resolve it
          // again as a new session (the "launch" operation), and the board's model for those would win. A typed CLI
          // model or the light fallback has no T3 model, so T3's default runs, as the run's detail says.
          ...(model.profile && !fallback
            ? { modelChoice: model.profile.tier ? { tier: model.profile.tier } : { profile: model.profile.id } }
            : { defaultModel: true }),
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
        },
        AUTOPILOT_ACTOR,
      );
    // T3 answers the launch at once and makes the worktree afterwards, starting with a `git fetch` in the project's
    // checkout. Launches in one pass would fetch side by side and all but one fail, so each holds the repository's gate
    // until T3 is past preparing its workspace.
    const launchAndSettle = async () => {
      const launch = await launchThread();
      // The launch knows best: the model's provider may not be ready, or T3 may no longer offer it.
      const ran = launch.suggestionUnavailable ? null : t3Model;
      update({ runner: "t3", threadUrl: launch.link.url, model: record(ran) });
      if (launch.suggestionUnavailable && described) update({ detail: t3Note(launch.suggestionUnavailable) });
      if (launch.link.kind === "t3_thread") await settle(launch.link, request.run.id);
      return launch;
    };
    const repo = project.workspaceRoot;
    const launch = await whileUnavailable(
      () => (repo ? gate.run(repo, launchAndSettle) : launchAndSettle()),
      hold,
      request.stillWanted,
    );
    return { runner: "t3", threadUrl: launch.link.url, result: null };
  };

  /** Throws when the worktree isn't at `expected`, saying whether the branch merely moved ahead of it. */
  const checkHead = async (cwd: string, expected: string): Promise<void> => {
    const head = (await runGit(["rev-parse", "HEAD"], cwd)).stdout.trim();
    if (head === expected) return;
    const moved = (await runGit(["merge-base", "--is-ancestor", expected, head], cwd)).code === 0;
    throw new WorktreeHeadError(
      moved
        ? `The branch moved on: the worktree is at ${head.slice(0, 7)}, past ${expected.slice(0, 7)}`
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
    where: Pick<AgentArgsInput, "defaultBranch" | "boardMcpConfig" | "ownMcp"> & {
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
    const plan = headlessRun(request, options, task, settings, {
      access,
      outputSchema: request.outputSchema,
      untrusted: request.untrustedInput,
      tools: request.tools,
      deniedTools: request.deniedTools,
      unguarded: !where.pushGuard,
      runTools: Boolean(request.runTools),
    });
    const { driver, resolved } = plan;
    const preset = driver.capabilities.presetSessionId ? newSessionId() : null;
    let sessionId: string | null = preset;
    update({ ...started, model: runModelRecord(resolved), ...(preset ? { sessionId: preset } : {}) });
    if (preset) link(driver.harness, preset);
    update({ detail: plan.note });
    const found = (id: string) => {
      if (sessionId) return;
      sessionId = id;
      update({ sessionId: id });
      link(driver.harness, id);
    };
    const guard = where.pushGuard ?? null;
    // Before the agent starts: the guard as written, and the way the agent's own git will run it.
    const armed = guard ? await armPushGuard(guard, probeHooks) : null;
    if (armed?.replaced) guardReplaced(task, update);
    const tools = request.runTools ? await mintRunTools(request.run.id, request.runTools, options) : null;
    // The window the push check reads the clone's reflog in: from just before the agent starts to after it ends.
    let pushStart: PushCheckStart | null = null;
    if (task && where.pushTo && access === "edit") {
      try {
        pushStart = await startPushCheck(runGit, where.cwd, {
          defaultBranch: where.defaultBranch ?? null,
          branch: where.pushTo,
        });
      } catch (error) {
        update({ detail: [plan.note, pushCheckUnknown([messageOf(error)])].filter(Boolean).join("\n") });
      }
    }
    try {
      const env = {
        ...(armed ? armed.env : {}),
        ...mcpWaitEnv({ access, untrusted: request.untrustedInput, tools: request.tools, runTools: Boolean(tools) }),
        ...(tools && driver.runTokenFromEnv ? { [RUN_TOKEN_ENV]: tools.token } : {}),
      };
      const argsInput: AgentArgsInput = {
        access,
        budgetUsd: options.budgetUsd,
        // Ignored by a driver that can't preset one.
        sessionId: preset ?? "",
        model: resolved.model,
        effort: resolved.effort,
        name: autopilotSessionName(request.label, task),
        defaultBranch: where.defaultBranch,
        ...(request.tools ? { tools: request.tools } : {}),
        ...(request.deniedTools ? { deniedTools: request.deniedTools } : {}),
        ...(request.untrustedInput ? { untrusted: true } : {}),
        ...(where.boardMcpConfig ? { boardMcpConfig: where.boardMcpConfig } : {}),
        ...(where.ownMcp ? { ownMcp: where.ownMcp } : {}),
        ...(tools ? { runTools: { url: tools.url, configPath: tools.configPath } } : {}),
        ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
      };
      const stdout = await withDriverArgs(driver, argsInput, (args) =>
        runAgent({
          cli: harnessCliSetting(settings, driver.harness),
          command: driver.command,
          label: driver.label,
          cwd: where.cwd,
          prompt: driverStdin(driver, where.prompt),
          timeoutMs: options.timeoutMinutes * 60_000,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
          ...(driver.sessionIdOf
            ? {
                onStdoutLine: (line: string) => {
                  const id = driver.sessionIdOf?.(line);
                  if (id) found(id);
                },
              }
            : {}),
          args,
        }),
      );
      const outcome = driver.parse(stdout, request.outputSchema);
      // A run whose id came only in its final output (a fake, or a line the stream split oddly) is still linked.
      if (outcome.sessionId && !driver.capabilities.presetSessionId) found(outcome.sessionId);
      if (outcome.costUsd !== null) update({ costUsd: outcome.costUsd });
      // A run whose session keeps a transcript is read from it; one that keeps none is stored from its own output.
      try {
        deps.services().usage.recordRun({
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
        log.warn(`[autopilot] couldn't record the usage of run ${request.run.id}: ${messageOf(error)}`);
      }
      if (!outcome.ok) throw new Error(`${driver.label} stopped: ${outcome.error ?? "unknown error"}`);
      return { outcome, sessionId };
    } finally {
      await tools?.release();
      // However the run ended: a hook installer the agent ran may have written over the folder guard's pre-push.
      if (guard) {
        try {
          if (checkPushGuard(guard, armed?.mode) && !armed?.replaced) guardReplaced(task, update);
        } catch (error) {
          // Something took the guard away and it couldn't be put back: as much a reason to look as a replaced one.
          guardReplaced(task, update, guardLostNote(messageOf(error)));
        }
      }
      if (pushStart) await checkPushes(where.cwd, pushStart, task, update, plan.note);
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
    detail: string,
  ) => {
    let unknown: string[];
    try {
      const checked = await checkRunPushes(runGit, cwd, start);
      if (checked.flagged.length > 0) flagRun(task, update, pushCheckNote(checked.flagged));
      unknown = checked.unknown;
    } catch (error) {
      unknown = [messageOf(error)];
    }
    if (unknown.length === 0) return;
    const note = pushCheckUnknown(unknown);
    log.warn(`[autopilot] ${task ? taskLabel(task) : "a run with no task"}: ${note}`);
    update({ detail: [detail, note].filter(Boolean).join("\n") });
  };

  /**
   * A run's board-served tools: a token bound to the run and its scope, living a little longer than the run may, and
   * the MCP config naming them, in a folder of its own outside the worktree (it carries the token, so the agent's
   * file tools can't reach it). `release` revokes the token and removes the folder.
   */
  const mintRunTools = async (runId: string, scope: RunToolScope, options: RunnerOptions) => {
    if (!deps.runTools) throw new Error("The board's run tools aren't available to the runner");
    const minted = deps.runTools.mint(runId, scope, options.timeoutMinutes * 60_000 + RUN_TOOLS_GRACE_MS);
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), `${BRAND.id}-run-tools-`));
      const configPath = join(dir, "mcp.json");
      await writeFile(configPath, runToolsMcpConfig(minted.url, minted.token), { mode: 0o600 });
      const folder = dir;
      return {
        url: minted.url,
        token: minted.token,
        configPath,
        release: async () => {
          minted.revoke();
          await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
            log.warn(`[autopilot] couldn't remove ${folder}: ${messageOf(error)}`);
          });
        },
      };
    } catch (error) {
      minted.revoke();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => null);
      throw error;
    }
  };

  const startHeadless = async (
    request: RunnerRequest,
    task: TaskSummary,
    options: RunnerOptions,
    update: (patch: RunPatch) => void,
  ): Promise<RunnerResult> => {
    const s = deps.services();
    const project = s.projects.get(task.projectId);
    if (!project.workspaceRoot) throw new Error(`${project.title} has no workspace folder to make a worktree from`);
    const worktree = await createWorktree(runGit, {
      repo: project.workspaceRoot,
      root: deps.worktreesDir,
      taskNumber: taskNumberValue(task),
      runId: request.run.id,
      baseRef: request.workspace?.prBase || request.workspace?.baseRef,
      baseFromOrigin: Boolean(request.workspace?.prBase) || Boolean(request.workspace?.fromOrigin),
      branch: request.workspace?.branch,
      // A reviewer can't push, so it may read the default branch too.
      readOnly: request.access === "read-only",
      pushGuard: true,
    });
    // Before the agent costs anything: it must be reading the commit it was asked about.
    if (request.expectHead) {
      try {
        await checkHead(worktree.path, request.expectHead);
      } catch (error) {
        // The run records no worktree yet, so cleanup would never find this one: remove it now, with its branch (the
        // agent never ran, so the branch holds nothing of its own).
        await removeWorktree(runGit, worktree.path).catch(() => null);
        await runGit(["branch", "-D", worktree.branch], project.workspaceRoot).catch(() => null);
        throw error;
      }
    }
    const settings = s.settings.get();
    const readOnly = request.access === "read-only" || request.access === "none";
    const machine = deps.machine?.() ?? null;
    // Outside the worktree: the config may carry the server's token.
    const ownMcpDir = machine && deps.boardMcp ? await mkdtemp(join(tmpdir(), `${BRAND.id}-mcp-`)) : null;
    let outcome: AgentOutcome;
    let sessionId: string | null;
    try {
      let ownMcp: AgentArgsInput["ownMcp"];
      if (ownMcpDir) {
        const own = deps.boardMcp!();
        const configPath = join(ownMcpDir, "mcp.json");
        await writeFile(configPath, boardMcpConfig(own.url, own.token), { mode: 0o600 });
        ownMcp = { url: own.url, configPath, token: own.token !== null };
      }
      ({ outcome, sessionId } = await runOnDriver(
        request,
        task,
        options,
        settings,
        {
          cwd: worktree.path,
          prompt: `${request.prompt}\n\n${headlessWorkspaceNote(worktree, readOnly, request.workspace?.branch ? null : request.workspace?.prBase)}`,
          defaultBranch: worktree.defaultBranch,
          pushGuard: worktree.pushGuard,
          pushTo: worktree.pushTo,
          ...(ownMcp ? { ownMcp } : {}),
        },
        { runner: "headless", worktreePath: worktree.path },
        update,
        (harness, id) => {
          // The board can't link (or resume) an Antigravity session yet (#251): the run keeps its id alone.
          if (!SELF_LINKING_HARNESSES.includes(harness)) return;
          try {
            // So the card offers "Open in terminal" to resume the session in its worktree.
            s.links.add(
              task.id,
              {
                agentSession: { harness, sessionId: id, cwd: worktree.path, ...(machine ? { machine } : {}) },
                label: autopilotSessionName(request.label, task),
              },
              AUTOPILOT_ACTOR,
            );
            deps.sessionLinked?.(id);
          } catch (error) {
            log.warn(`[autopilot] couldn't link the session of ${taskLabel(task)}: ${messageOf(error)}`);
          }
        },
      ));
    } finally {
      if (ownMcpDir) await rm(ownMcpDir, { recursive: true, force: true }).catch(() => null);
    }
    return {
      runner: "headless",
      ...(sessionId ? { sessionId } : {}),
      worktreePath: worktree.path,
      ...(outcome.costUsd !== null ? { costUsd: outcome.costUsd } : {}),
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
   * A run with no task (a digest, a scheduled agent): headless, in an empty folder of its own that is removed
   * afterwards. With a `repo` it can use git there, so it gets Claude Code's push deny rules: there is no worktree for
   * the pre-push guard, so an editing run never goes to a harness that lacks them (DriverNeeds.unguarded).
   */
  const startDetached = async (request: RunnerRequest, update: (patch: RunPatch) => void): Promise<RunnerResult> => {
    const options = readRunnerOptions(request.options, deps.services().autopilot.engine().agentDefaults);
    if (request.kind === "nudge") throw new Error("A run with no task has no thread to nudge");
    if (options.runner === "t3") throw new Error("A run with no task can't run in T3 Code");
    const settings = deps.services().settings.get();
    const defaultBranch = request.repo ? await defaultBranchOf(runGit, request.repo).catch(() => null) : null;
    // A scheduled agent passes `repo` (null when its project has no folder), so it always gets the note.
    const prompt =
      request.repo !== undefined
        ? `${request.prompt}

You are running unattended as ${BRAND.name} Autopilot, with no task and no worktree, in an empty temporary folder. ${SAFETY(defaultBranch)}`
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
          await checkHead(worktree.path, request.expectHead);
        } catch (error) {
          await dropCheckout(worktree, request.repo);
          throw error;
        }
      }
    }
    const cwd = worktree?.path ?? (await mkdtemp(join(tmpdir(), `${BRAND.id}-run-`)));
    // The board's MCP config carries its token, so it sits outside the folder the agent may read.
    const mcpDir = request.boardTools ? await mkdtemp(join(tmpdir(), `${BRAND.id}-mcp-`)) : null;
    try {
      let mcpConfig: string | null = null;
      if (mcpDir) {
        if (!request.untrustedInput || request.access !== "read-only") {
          throw new Error("Board tools in a task-less run are only for a read-only run that reads untrusted input");
        }
        const board = deps.boardMcp?.();
        if (!board) throw new Error("The board's MCP endpoint isn't known to the runner");
        mcpConfig = join(mcpDir, "mcp.json");
        await writeFile(mcpConfig, boardMcpConfig(board.url, board.token, request.boardActor), { mode: 0o600 });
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
          ...(worktree ? { pushGuard: worktree.pushGuard } : {}),
          ...(mcpConfig ? { boardMcpConfig: mcpConfig } : {}),
        },
        { runner: "headless" },
        update,
        () => {},
      );
      return {
        runner: "headless",
        ...(sessionId ? { sessionId } : {}),
        ...(outcome.costUsd !== null ? { costUsd: outcome.costUsd } : {}),
        result: outcome.result,
        ...(request.outputSchema ? { output: outcome.output } : {}),
      };
    } finally {
      // A read-only checkout holds nothing of the agent's: it goes with the run.
      if (worktree) await dropCheckout(worktree, request.repo!);
      for (const dir of [worktree ? null : cwd, mcpDir]) {
        if (!dir) continue;
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
          log.warn(`[autopilot] couldn't remove ${dir}: ${messageOf(error)}`);
        });
      }
    }
  };

  return {
    async start(request, update = () => {}) {
      if (!request.run.taskId) return startDetached(request, update);
      const task = taskOf(request.run.taskId);
      if (request.kind === "nudge") return nudge(request, task, update);
      const options = readRunnerOptions(request.options, deps.services().autopilot.engine().agentDefaults);
      if (needsHeadless(request)) {
        if (options.runner === "t3")
          throw new Error("This action needs a headless run, but the automation runs only in T3 Code");
        return startHeadless(request, task, options, update);
      }
      if (options.runner === "headless") return startHeadless(request, task, options, update);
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
