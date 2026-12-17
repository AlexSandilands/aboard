import { createHash } from "node:crypto";
import {
  AGENT_HARNESSES,
  CLOUD_MCP_NAME,
  McpServerName,
  RUN_MCP_NAME,
  initialEffort,
  initialModel,
  initialWhere,
  taskHandoffPrompt,
  taskLabel,
  toSessionWorkspace,
  type AgentHarness,
  type HandoffMode,
  type SessionLaunchOptions,
  type SessionWorkspace,
  type StartSessionInput,
  type StartSessionResult,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Services } from "../services/types.ts";
import type { TaskThreadInput, TaskThreadLaunch } from "./t3.ts";

// Starting a task's agent without a dialog, as the card's code hand-off would: start_task_thread's launch. The thread
// or session starts on the task's machine through the same integration calls the card's dialogs make, on the
// defaults those dialogs open on. See docs/features/agent-sessions.md.

/** What start_task_thread asks for. */
export interface TaskLaunchInput {
  /** A T3 Code thread, or a CLI session in tmux on the machine. */
  via: "t3" | "session";
  mode: HandoffMode;
  /** The CLI for a session; Claude Code when absent. */
  harness?: AgentHarness | undefined;
  baseRef?: string | undefined;
  startFromOrigin?: boolean | undefined;
  /** A follow-up's epic branch while a Done task's code is only there (epicBranchOf). */
  epicBranch: string | null;
}

export type TaskLaunched =
  | { via: "t3"; launch: TaskThreadLaunch }
  | {
      via: "session";
      harness: AgentHarness;
      session: StartSessionResult;
      model: string | null;
      workspace: SessionWorkspace;
    };

export interface TaskLauncher {
  launch(taskId: string, input: TaskLaunchInput, actor: string): Promise<TaskLaunched>;
}

/**
 * The same id for every attempt at the task's next thread, as a UUID (v5 layout). T3 de-duplicates launches by it,
 * so a retry after a lost reply, or a second call racing the first, returns the thread instead of starting another.
 * `threadsLinked` counts every thread ever linked, so unlinking one doesn't bring an old id back.
 */
export function launchCommandId(taskId: string, threadsLinked: number): string {
  const hex = createHash("sha1").update(`start_task_thread:${taskId}:${threadsLinked}`).digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The branch a new worktree starts from when the agent named none: an integration epic's task starts from origin's copy
 * of its branch, where the tasks before it merged. So does a follow-up, unless the task is Done and its code already
 * reached the default branch with the epic (a task in Review is still on its way into the epic's branch).
 */
const epicBase = (task: TaskSummary, input: TaskLaunchInput): string | null =>
  task.integrationBranch && (input.mode !== "followup" || input.epicBranch || task.status !== "done")
    ? task.integrationBranch
    : null;

/** The T3 launch the card's dialog would send, left to autoLaunchSettings to fill in from the machine's options. */
export function t3LaunchInput(
  task: TaskSummary,
  input: TaskLaunchInput,
  prompt: string,
  commandId: string,
): TaskThreadInput {
  const base = input.baseRef ?? epicBase(task, input);
  return {
    prompt,
    commandId,
    work: input.mode === "work",
    ...(input.mode === "followup" ? { followUp: true } : {}),
    ...(base ? { baseRef: base } : {}),
    ...(input.startFromOrigin !== undefined
      ? { startFromOrigin: input.startFromOrigin }
      : !input.baseRef && base
        ? { startFromOrigin: true }
        : {}),
  };
}

/** The session the card's session dialog would start, on the defaults it opens on (initialModel, initialWhere). */
export function sessionLaunchInput(
  task: TaskSummary,
  options: SessionLaunchOptions,
  input: TaskLaunchInput,
  harness: AgentHarness,
  prompt: string,
): StartSessionInput {
  const plan = input.mode === "plan";
  let workspace: SessionWorkspace | null;
  if (input.baseRef) {
    if (!options.isRepo) {
      throw new AppError(
        "VALIDATION",
        `${options.workspaceRoot ?? "The project's folder"} isn't a git repository, so a session can't branch from ` +
          input.baseRef,
      );
    }
    // The dialog's branch picker lists origin's copies beside the local branches: "from origin" picks that one.
    const origin = `origin/${input.baseRef}`;
    const fromOrigin = input.startFromOrigin && options.branches.includes(origin);
    workspace = { mode: "new_worktree", baseRef: fromOrigin ? origin : input.baseRef };
  } else {
    // A follow-up starts where the code is: the epic's branch while it's only there, as the dialog does.
    const integrationBranch = input.mode === "followup" ? input.epicBranch : epicBase(task, input);
    workspace = toSessionWorkspace(initialWhere(options, integrationBranch));
  }
  if (!workspace) throw new AppError("VALIDATION", "The project has no branch to start a worktree from; pass baseRef");
  const model = initialModel(options, harness, plan);
  return {
    harness,
    mode: input.mode,
    prompt,
    model: model || null,
    effort: initialEffort(options, harness, plan),
    workspace,
    // The machine gives a session the board's own server under this name; sent for the short prompt a command takes.
    ...(McpServerName.safeParse(RUN_MCP_NAME).success ? { mcpName: RUN_MCP_NAME } : {}),
  };
}

export function createTaskLauncher(deps: {
  services: () => Pick<Services, "tasks" | "links">;
  /** The board's origin, for the prompt. */
  boardUrl: () => string;
  /** A T3 thread without the dialog, on the task's machine (launchT3TaskThread, handed over first as a dialog does). */
  launchThread: (taskId: string, input: TaskThreadInput, actor: string) => Promise<TaskThreadLaunch>;
  sessionOptions: (taskId: string) => Promise<SessionLaunchOptions>;
  startSession: (taskId: string, input: StartSessionInput, actor: string) => Promise<StartSessionResult>;
}): TaskLauncher {
  return {
    async launch(taskId, input, actor) {
      const task = deps.services().tasks.summary(taskId);
      if (input.via === "t3") {
        const prompt = taskHandoffPrompt({
          task,
          boardUrl: deps.boardUrl(),
          mode: input.mode,
          linkedThread: true,
          epicBranch: input.epicBranch,
          // A thread runs in the machine's T3 Code, on its user's own setup, as a custom hand-off's thread does.
          mcpName: CLOUD_MCP_NAME,
        });
        const commandId = launchCommandId(task.id, deps.services().links.threadsLinked(task.id));
        const launch = await deps.launchThread(task.id, t3LaunchInput(task, input, prompt, commandId), actor);
        return { via: "t3", launch };
      }
      const harness = input.harness ?? "claude-code";
      const options = await deps.sessionOptions(task.id);
      const cli = options.clis.find((c) => c.harness === harness);
      if (!cli?.available) {
        const label = AGENT_HARNESSES[harness].label;
        const others = options.clis.filter((c) => c.available).map((c) => c.harness);
        throw new AppError(
          "VALIDATION",
          (cli?.reason ?? `${label} isn't installed where ${taskLabel(task)} runs`) +
            (others.length ? `. Available there: ${others.join(", ")} (pass harness)` : ""),
        );
      }
      const prompt = taskHandoffPrompt({
        task,
        boardUrl: deps.boardUrl(),
        mode: input.mode,
        linkedSession: true,
        // Codex picks its own session id, so its prompt asks it to link itself.
        sessionHarness: harness,
        epicBranch: input.epicBranch,
        mcpName: RUN_MCP_NAME,
      });
      const start = sessionLaunchInput(task, options, input, harness, prompt);
      const session = await deps.startSession(task.id, start, actor);
      return { via: "session", harness, session, model: start.model, workspace: start.workspace };
    },
  };
}
