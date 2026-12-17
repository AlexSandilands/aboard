import { randomBytes, randomUUID } from "node:crypto";
import {
  taskNumberValue,
  taskLabel,
  AGENT_HARNESSES,
  type AgentHarness,
  LAUNCHABLE_HARNESSES,
  handoffModeError,
  sessionLabel,
  withLaunchToken,
  StartSessionInput as StartSessionInputSchema,
  profileCliEffort,
  profileCliModel,
  resolveOperationChoice,
  type CliEffort,
  cliEffortFor,
  type ModelChoice,
  type SessionLaunchOptions,
  type StartSessionInput,
  type StartSessionResult,
  type TaskBranch,
  type TaskSummary,
  linkBranches,
  type T3LaunchOptions,
  tmuxAttachCommand,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Services } from "../services/types.ts";
import type { RemoteWork } from "./fleet/remoteWork.ts";
import { tmuxSessionName } from "./remoteTerminal.ts";
import { messageOf } from "./util.ts";

// Starting a new Claude Code, Codex, Copilot CLI or Antigravity session on a task: on the machine that holds the task,
// or the one it is handed to first, which makes the folder, links the session and starts the CLI by itself in tmux.
// Cortex has no folder or terminal of its own to start one in. See docs/features/agent-sessions.md and ADR 0009.

export interface SessionLaunchIntegration {
  /**
   * What the launch dialog offers for a task: the machine's CLIs and branches, the tier's models. `choice` is a custom
   * hand-off's model, which the models then follow instead of the task's own. `moveTo`: the machine the window's strip
   * picked for a session that writes code on a started task.
   */
  options(taskId: string, choice?: ModelChoice, moveTo?: string): Promise<SessionLaunchOptions>;
  /** The task's own branches, as its links name them, for the T3 dialog's picker. */
  taskBranches(taskId: string): Promise<TaskBranch[]>;
  /** Has the machine holding the task make the folder, link the session and start the CLI in tmux there. */
  start(taskId: string, input: StartSessionInput, actor: string): Promise<StartSessionResult>;
  /**
   * Throws what `start` would refuse of this input on `machine` before reaching it: the input itself, the mode for the
   * task, and what a session there can't take. Checked before a task is handed over for the session (launchOn.ts).
   */
  checkOnMachine(taskId: string, input: StartSessionInput, machine: { name: string }): void;
}

type SessionServices = Pick<Services, "tasks" | "settings">;

/** The effort a launch asked for, when the harness's CLI takes it. Refused otherwise: it would only fail in the terminal. */
function launchEffort(harness: AgentHarness, effort: CliEffort | null | undefined): CliEffort | null {
  if (!effort) return null;
  const level = cliEffortFor(harness, effort);
  if (!level) throw new AppError("VALIDATION", `${AGENT_HARNESSES[harness].label} has no effort ${effort}`);
  return level;
}

/** A task no machine holds, or will be handed to: there is nowhere to start its session. */
const noMachine = (task: TaskSummary) =>
  new AppError(
    "CONFLICT",
    `No machine holds ${taskLabel(task)}, so there is nowhere to start a session: choose a connected machine for it under Run on.`,
  );

export function createSessionLaunch(deps: {
  services: () => SessionServices;
  /** The machine holding a task, which makes a session's folder and link there; Cortex's only. */
  remote?: () => Pick<RemoteWork, "holder" | "prepareSession" | "sessionOptions">;
  /**
   * The machine a session on a task it doesn't hold would be handed to first (ADR 0020, machines/launchOn.ts): its
   * options are that machine's, as for a held task. The start goes through the hand-over, wrapped by the caller.
   */
  launchTarget?: (taskId: string, moveTo?: string | null) => { id: string; name: string } | null;
  /** Whether a session that writes code started with `moveTo` moves the task (machines/launchOn.ts `move`, #234). */
  moves?: (taskId: string, moveTo: string) => boolean;
}): SessionLaunchIntegration {
  /**
   * The workspace of a session on a machine, refusing what one there can't take: images, and a workspace other than a
   * new worktree or its checkout.
   */
  const machineWorkspace = (task: TaskSummary, input: StartSessionInput, machine: { name: string }) => {
    if (input.attachmentIds?.length) {
      throw new AppError(
        "VALIDATION",
        `Images can't go with a session on ${machine.name} yet. Start it without them, or start a T3 Code thread there.`,
      );
    }
    const { workspace } = input;
    if (workspace.mode !== "new_worktree" && workspace.mode !== "current") {
      throw new AppError(
        "VALIDATION",
        `${taskLabel(task)} runs on ${machine.name}: a session there starts in a new worktree or in its checkout of the project.`,
      );
    }
    return workspace;
  };

  /** The input, checked as `start` does before it looks at where the task is. */
  const checkInput = (taskId: string, rawInput: unknown) => {
    const input = StartSessionInputSchema.parse(rawInput);
    const task = deps.services().tasks.summary(taskId);
    // An epic's session orchestrates its tasks; a task's does its own work.
    const modeError = handoffModeError(task, input.mode === "fix" ? "work" : input.mode);
    if (modeError) throw new AppError("VALIDATION", modeError);
    return { input, task };
  };

  /**
   * A session for a task a connected machine holds: the machine makes the folder, links the session and starts the CLI
   * by itself in a detached tmux session, which the user attaches to there.
   */
  const startDetachedOnMachine = async (
    task: TaskSummary,
    input: StartSessionInput,
    machine: { id: string; name: string },
    actor: string,
  ): Promise<StartSessionResult> => {
    const workspace = machineWorkspace(task, input, machine);
    const effort = launchEffort(input.harness, input.effort);
    const runId = randomUUID();
    const sessionId = AGENT_HARNESSES[input.harness].presetSessionId ? runId : null;
    const tmuxName = tmuxSessionName(runId);
    // Every machine that starts sessions by itself takes launch tokens.
    const launchToken = sessionId === null ? randomBytes(9).toString("hex") : undefined;
    const label = input.label ?? sessionLabel(input.mode, taskNumberValue(task));
    const prepared = await deps.remote!().prepareSession(task.id, {
      taskId: task.id,
      harness: input.harness,
      sessionId,
      label,
      tmux: tmuxName,
      ...(launchToken ? { launch: launchToken } : {}),
      workspace:
        workspace.mode === "new_worktree" ? { mode: "new_worktree", baseRef: workspace.baseRef } : { mode: "current" },
      actor,
      start: {
        model: input.model,
        effort,
        permissions: input.permissions ?? "default",
        prompt: launchToken ? withLaunchToken(input.prompt, input.harness, launchToken) : input.prompt,
      },
    })!;
    return {
      launched: true,
      command: tmuxAttachCommand(tmuxName),
      error: null,
      cwd: prepared.cwd,
      branch: prepared.branch,
      shortPrompt: null,
      shortReason: null,
      linkId: prepared.linkId,
      detached: { machine: machine.name, tmux: tmuxName },
    };
  };

  /** The dialog's folder, branches and CLIs as the machine has them. */
  const optionsThere = async (machine: { id: string; name: string }, projectId: string) => {
    try {
      return await deps.remote!().sessionOptions(machine, projectId);
    } catch (error) {
      const reason = messageOf(error);
      return {
        workspaceRoot: null,
        isRepo: false,
        branches: [],
        defaultBaseRef: null,
        clis: LAUNCHABLE_HARNESSES.map((harness) => ({ harness, available: false, path: null, reason })),
      };
    }
  };

  return {
    async options(taskId, choice, moveTo) {
      const task = deps.services().tasks.summary(taskId);
      const settings = deps.services().settings.get();
      const tier = task.suggestedModel?.tier ?? null;
      const model = resolveOperationChoice("launch", { task, automation: choice ? [choice] : [] }, settings);
      // A task with nothing chosen and no tier (the light fallback) keeps each CLI's default, as it always has.
      const profile = model.source === "fallback" ? null : model.profile;
      // A model typed for one provider fills in that CLI only.
      const typed = (harness: AgentHarness) => (model.explicit?.provider === harness ? model.explicit : null);
      const cliModel = (harness: AgentHarness) => typed(harness)?.model ?? profileCliModel(profile, harness);
      const cliEffort = (harness: AgentHarness) =>
        typed(harness) ? cliEffortFor(harness, typed(harness)?.effort) : profileCliEffort(profile, harness);
      // A task a machine holds runs its session there, and so does a Backlog task handed over when it starts. A started
      // task moved for this session (#234): where it goes.
      const moved = moveTo !== undefined && (deps.moves?.(task.id, moveTo) ?? false);
      const holder = moved
        ? (deps.launchTarget?.(task.id, moveTo) ?? null)
        : (deps.remote?.().holder(task.id) ?? deps.launchTarget?.(task.id) ?? null);
      if (!holder) throw noMachine(task);
      // Moved, the session starts from what is pushed: the branches the task's links name, from origin (which a move
      // fetches there), never a worktree or local branch the machine may still have from before.
      const movedBranches = moved
        ? linkBranches(task.links, { exclude: [task.integrationBranch], working: task.workingBranch })
        : null;
      const there = await optionsThere(holder, task.projectId);
      return {
        clis: there.clis,
        workspaceRoot: there.workspaceRoot,
        isRepo: there.isRepo,
        branches: movedBranches ? withOriginBranches(there.branches, movedBranches) : there.branches,
        defaultBaseRef: there.defaultBaseRef,
        taskBranches: movedBranches ?? [],
        models: {
          "claude-code": cliModel("claude-code"),
          codex: cliModel("codex"),
          "copilot-cli": cliModel("copilot-cli"),
          antigravity: cliModel("antigravity"),
        },
        efforts: {
          "claude-code": cliEffort("claude-code"),
          codex: cliEffort("codex"),
          "copilot-cli": cliEffort("copilot-cli"),
          antigravity: cliEffort("antigravity"),
        },
        tier,
        model: profile
          ? { name: profile.name, source: model.source === "label" ? "label" : "tier", label: model.label }
          : null,
        machine: { name: holder.name },
      };
    },

    // Cortex has no checkout to read worktrees from: the branches are the ones the task's links name.
    async taskBranches(taskId) {
      const task = deps.services().tasks.summary(taskId);
      return linkBranches(task.links, { exclude: [task.integrationBranch], working: task.workingBranch });
    },

    checkOnMachine(taskId, rawInput, machine) {
      const { input, task } = checkInput(taskId, rawInput);
      machineWorkspace(task, input, machine);
    },

    async start(taskId, rawInput, actor) {
      const { input, task } = checkInput(taskId, rawInput);
      const holder = deps.remote?.().holder(task.id);
      if (!holder) throw noMachine(task);
      return startDetachedOnMachine(task, input, holder, actor);
    },
  };
}

/**
 * The refs a moved session can start from, with each of the task's branches as `origin/<name>`: the destination
 * fetches origin before it makes the worktree, so a branch the machine with the code pushed is there to start from
 * even when this checkout hasn't fetched it yet (#234).
 */
export function withOriginBranches(branches: readonly string[], task: readonly TaskBranch[]): string[] {
  const extra = task.map((b) => `origin/${b.name}`).filter((ref) => !branches.includes(ref));
  return [...extra, ...branches];
}

/**
 * A moved thread's options (#234): the task's branches as its links name them, each on origin's refs so the new
 * worktree starts from what was pushed (the machine fetches first), and no worktree a machine kept from before.
 */
export function withMovedT3Branches(
  task: Pick<TaskSummary, "links" | "integrationBranch" | "workingBranch">,
  options: T3LaunchOptions,
): T3LaunchOptions {
  const branches = linkBranches(task.links, { exclude: [task.integrationBranch], working: task.workingBranch });
  const missing = branches
    .filter((b) => !options.refs.some((r) => r.isRemote && r.name === `origin/${b.name}`))
    .map((b) => ({ name: `origin/${b.name}`, isRemote: true, current: false, isDefault: false, worktreePath: null }));
  return { ...options, refs: [...missing, ...options.refs], taskBranches: branches };
}
