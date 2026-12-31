import { z } from "zod";
import {
  AGENT_HARNESSES,
  AgentHarness,
  taskLabel,
  defaultHandoffMode,
  HANDOFF_MODES,
  handoffModeError,
  implementingThread,
  T3_RUNTIME_MODES,
  type HandoffMode,
  type PlanDepth,
  type TaskSummary,
  taskField,
  actorField,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { TaskLaunched } from "../../integrations/agents/taskLaunch.ts";
import { linkText } from "../format.ts";
import {
  NOT_LET,
  agentsMayStart,
  askedMode,
  codeBranchOf,
  planDepthField,
  run,
  startRefusal,
  threadCallerRefusal,
  textResult,
  type ToolRegistrar,
} from "../shared.ts";

/** A branch name as git allows it, so the value can't be read as an option or a revision expression. */
// oxlint-disable-next-line eslint/no-control-regex -- git refuses control characters in ref names, so must we
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f\x7f]+(?<![./]|\.lock)$/;

/** The other ways to start the same session: only work has a subagent's prompt, and the prompt keeps what was asked. */
function otherWays(task: TaskSummary, mode: HandoffMode, planDepth: PlanDepth | undefined): string {
  const ref = `"${taskLabel(task)}"`;
  const asked =
    planDepth === "quick" ? ', planDepth: "quick"' : mode === defaultHandoffMode(task) ? "" : `, mode: "${mode}"`;
  const paste = `give the user get_handoff_prompt(${ref}${asked}) to paste into a new session.`;
  return mode === "work"
    ? `Start it another way: a subagent with get_handoff_prompt(${ref}, subagent: true), or ${paste}`
    : `Start it another way: ${paste}`;
}

/** Failures after which T3 may have started the thread anyway (keepsCommandId on the web side). */
const MAYBE_STARTED = new Set(["unreachable", "protocol-after-send"]);

const sentence = (text: string) => text.replace(/[.\s]+$/, "");

/** What the launch chose, since no dialog showed it to anyone. */
function launchSummary(started: TaskLaunched): string {
  if (started.via === "session") {
    const { session, workspace } = started;
    const where =
      workspace.mode === "new_worktree"
        ? `a new worktree from ${workspace.baseRef}${session.branch ? ` on branch ${session.branch}` : ""}`
        : workspace.mode === "existing_worktree"
          ? `the worktree of ${workspace.branch}`
          : "the project folder itself, which isn't a git repository: start such tasks one at a time";
    return `Model ${started.model ?? "the CLI's default"}, in ${where}. Attach to it there with \`${session.command}\`.`;
  }
  const { launch } = started;
  const access = T3_RUNTIME_MODES.find((m) => m.value === launch.runtimeMode)?.label ?? launch.runtimeMode;
  const where =
    launch.workspace.mode === "new_worktree"
      ? `a new worktree from ${launch.workspace.baseRef}${launch.workspace.startFromOrigin ? " (origin's copy)" : ""}`
      : "the project folder itself, which isn't a git repository: start such tasks one at a time";
  const skipped = launch.suggestionUnavailable
    ? ` (not the suggested model: ${sentence(launch.suggestionUnavailable)})`
    : "";
  return `Model ${launch.modelSelection.model}${skipped}, access ${access}, in ${where}.`;
}

/** T3 Code tools for an orchestrating agent (an epic's, or Sail's Orchestrate): start_task_thread and message_task_thread. */
export const registerThreadTools: ToolRegistrar = (server, tc) => {
  const { services, ctx, actor } = tc;
  /** Refuses an agent the user hasn't let start or message threads; a Sail run's agent is the user's own. */
  const assertLet = (then: string) => {
    if (!agentsMayStart(tc)) throw new AppError("VALIDATION", `${NOT_LET}. ${then}`);
  };
  /** On Cortex: refuses a caller who may not reach a thread on that machine (M3). Tell the user, don't go around it. */
  const assertMayDirect = (machine: { id: string; name: string } | null) => {
    if (ctx.config.role !== "cortex") return;
    const why = threadCallerRefusal(tc.fromRun, machine);
    if (why) throw new AppError("NEEDS_APPROVAL", `${why}. Tell the user, and don't start or message it another way.`);
  };

  server.registerTool(
    "start_task_thread",
    {
      title: "Start a task in a new T3 Code thread or CLI session",
      description:
        "Start an agent working on a task, as the task's code hand-off on the board does: a new T3 Code thread (via " +
        "t3, the default) or a CLI session in tmux (via session, Claude Code unless harness says), with the task's " +
        "hand-off prompt as its first message, linked to the task. It starts on the machine the task runs on: the " +
        "one holding it, else the one set on it, its epic or its project, or the board's pick for Any machine. Use " +
        "it when epic_overview (for an epic's tasks) says it can start. It starts on the model the task's settings " +
        "pick for work (the tool's default model for planning) and T3's default access, in a new git worktree " +
        "branched from baseRef (default: the task's target branch, which may be its epic's or its project's, else the default branch), so " +
        "tasks can run side by side. Calling it again after a failure returns the same T3 thread rather than " +
        "starting a second. Refused when the user hasn't let agents start threads, the task isn't approved, already " +
        "has an agent at work on it (use message_task_thread; a thread the user opened to ask about finished work " +
        "doesn't count), is blocked by unfinished tasks, or no machine can take it now; and to an app whose credential was added " +
        "by hand, an agent of a machine the user hasn't trusted, or of another machine than the one it starts on. Mode followup (a task in " +
        "Review or Done) starts an agent to ask about finished work, from the branch it merged into while the code is only " +
        "there; the board never messages it.",
      inputSchema: {
        task: taskField,
        via: z
          .enum(["t3", "session"])
          .optional()
          .describe("t3 (default): a T3 Code thread. session: a CLI session in tmux on the machine."),
        harness: AgentHarness.optional().describe(
          "For via session: the CLI to start. Defaults to claude-code; refused, with the ones there, when the machine " +
            "hasn't got it.",
        ),
        mode: z
          .enum(HANDOFF_MODES)
          .optional()
          .describe(
            "Defaults like get_handoff_prompt: plan for tasks in Backlog or without a plan, followup for a Done " +
              "task, else work.",
          ),
        planDepth: planDepthField,
        baseRef: z
          .string()
          // A refine, not .regex(): a pattern goes into the tool's schema, and this one's lookarounds would make an
          // agent on Go's RE2 (agy) refuse every tool of the server.
          .refine((ref) => BRANCH.test(ref), "Not a branch name")
          .optional()
          .describe("Branch to start the worktree from, e.g. another task's branch when one builds on it."),
        startFromOrigin: z
          .boolean()
          .optional()
          .describe(
            "Branch from origin's copy of baseRef instead of the local branch. Defaults to false with a baseRef, " +
              "else to T3's setting (true for a target branch).",
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        const task = services.tasks.summary(services.tasks.resolveId(args.task));
        const ref = `"${taskLabel(task)}"`;
        const via = args.via ?? "t3";
        const mode: HandoffMode = askedMode(args) ?? defaultHandoffMode(task);
        const problem = handoffModeError(task, mode);
        if (problem) throw new AppError("VALIDATION", problem);
        const fallback = otherWays(task, mode, args.planDepth);
        assertLet(fallback);
        const refused = startRefusal(services, task, mode);
        if (refused) throw new AppError(refused.code, refused.message);
        if (ctx.config.role === "cortex") {
          let where: { id: string; name: string } | null;
          try {
            where = ctx.integrations.launchWhere(task.id, via);
          } catch (error) {
            if (!(error instanceof AppError)) throw error;
            throw new AppError(error.code, `${sentence(error.message)}. ${fallback}`, error.details);
          }
          assertMayDirect(where);
        }
        let started: TaskLaunched;
        try {
          started = await ctx.integrations.launchTask(
            task.id,
            {
              via,
              mode,
              planDepth: args.planDepth,
              harness: args.harness,
              baseRef: args.baseRef,
              startFromOrigin: args.startFromOrigin,
              codeBranch: mode === "followup" ? codeBranchOf(services, task) : null,
            },
            actor(args.actor),
          );
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          const t3 = (error.details as { t3?: string } | undefined)?.t3;
          const next =
            t3 && MAYBE_STARTED.has(t3)
              ? `T3 Code may have started the thread anyway. Call start_task_thread(${ref}) again with the same ` +
                "arguments: it returns that thread rather than starting another. Don't start the task another way."
              : error.code === "NEEDS_APPROVAL"
                ? "Tell the user, and don't start the task another way."
                : fallback;
          throw new AppError(error.code, `${sentence(error.message)}. ${next}`, error.details);
        }
        const prompt = args.planDepth === "quick" ? "quick plan" : mode;
        const follow = `Follow it with ${task.parent ? "epic_overview" : "get_task"}`;
        if (started.via === "t3") {
          const link = started.launch.link;
          const machine = link.kind === "t3_thread" && link.ref.machine ? ` on ${link.ref.machine.name}` : "";
          return textResult(
            `Started ${taskLabel(task)} in a new T3 Code thread${machine} (${prompt} prompt) and linked it: ` +
              `${linkText(link)}\n${launchSummary(started)}\n` +
              `${follow}, or message it with message_task_thread(${ref}, ...).`,
          );
        }
        const { session, harness } = started;
        const label = AGENT_HARNESSES[harness].label;
        const linked = session.linkId
          ? "and linked it"
          : "; it links itself to the task once it runs, as this CLI picks its own session id";
        return textResult(
          `Started ${taskLabel(task)} in a new ${label} session on ${session.detached.machine} (${prompt} prompt) ${linked}.\n` +
            `${launchSummary(started)}\n${follow}; leave it an add_note on the task to tell it something.`,
        );
      }),
  );

  server.registerTool(
    "message_task_thread",
    {
      title: "Message a task's T3 Code thread",
      description:
        "Send a message into the T3 Code thread that worked on a task: T3 starts a turn, or queues it behind the " +
        "one running. It arrives marked as coming from the orchestrating agent. Use it to answer a blocked step, " +
        "nudge a stalled thread or redirect a task started with start_task_thread. Never goes to a thread the user " +
        "opened on the finished task to ask about it; with no other thread it is refused, so start_task_thread " +
        "instead. Only for T3 threads; for a session the user started, add_note on the task instead, which it reads " +
        "on its next get_task. Refused until the user turns on Let agents start threads (Settings), and to an app whose credential was " +
        "added by hand, an agent of a machine the user hasn't trusted, or of another machine than the thread's.",
      inputSchema: {
        task: taskField,
        text: z.string().trim().min(1).describe("The message, written to the agent working on the task."),
      },
    },
    (args) =>
      run(async () => {
        const task = services.tasks.summary(services.tasks.resolveId(args.task));
        assertLet("Leave the session an add_note on the task instead.");
        // The thread is in a machine's T3 Code, which answers for itself.
        services.approvals.assertApproved(task.id);
        const thread = implementingThread(task);
        if (!thread) {
          throw new AppError(
            "VALIDATION",
            `${taskLabel(task)} has no T3 thread to message: none is linked, or the ones linked are archived or were ` +
              `opened to ask about the finished work, which a message would interrupt. Start one with ` +
              `start_task_thread("${taskLabel(task)}"), or leave the session an add_note on the task instead.`,
          );
        }
        if (ctx.config.role === "cortex") {
          // A link names its machine by the runner's instance id; the message goes to the machine holding the task.
          // Both must be the caller's own.
          const there = thread.ref.machine;
          const known = there ? services.fleet.byInstance(there.id) : null;
          assertMayDirect(known ? { id: known.id, name: known.name } : there ? { id: "", name: there.name } : null);
          const hold = services.holds.get(task.id);
          if (hold) assertMayDirect({ id: hold.machineId, name: services.fleet.get(hold.machineId).name });
        }
        // T3 shows it as the user's own message, so say who really sent it.
        const text = `From an orchestrating agent (sent through the board):\n\n${args.text}`;
        await ctx.integrations.messageT3Thread(thread, text);
        return textResult(`Sent to ${taskLabel(task)}'s thread: ${linkText(thread)}`);
      }),
  );
};
