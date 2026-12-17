import { z } from "zod";
import {
  taskLabel,
  defaultHandoffMode,
  HANDOFF_MODES,
  handoffModeError,
  implementingThread,
  type HandoffMode,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { linkText } from "../format.ts";
import { T3_UNAVAILABLE, actorField, run, taskField, textResult, type ToolRegistrar } from "../shared.ts";

/** A branch name as git allows it, so the value can't be read as an option or a revision expression. */
// oxlint-disable-next-line eslint/no-control-regex -- git refuses control characters in ref names, so must we
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f\x7f]+(?<![./]|\.lock)$/;

const fallback = (ref: string) =>
  `Start it another way: a subagent with get_handoff_prompt(${ref}, subagent: true), or give the user ` +
  `get_handoff_prompt(${ref}) to paste into a new session.`;

/** T3 Code tools for an orchestrating agent (an epic's, or Sail's Orchestrate): start_task_thread and message_task_thread. */
export const registerThreadTools: ToolRegistrar = (server, { services, ctx }) => {
  server.registerTool(
    "start_task_thread",
    {
      title: "Start a task in a new T3 Code thread",
      description:
        "Start a new T3 Code thread working on a task, with the task's hand-off prompt as its first message, and " +
        "link it to the task. Use it when epic_overview (for an epic's tasks) says T3 Code is available. The " +
        "thread starts on T3's default model and access (the task's suggested model for work), in a new git " +
        "worktree branched from baseRef (default: the epic's integration branch when it has one, else the default " +
        "branch), so tasks can run side by side. Calling it " +
        "again after a failure returns the same thread rather than starting a second. Refused when the task already " +
        "has a thread working on it (use message_task_thread; a thread the user opened to ask about finished work " +
        "doesn't count), is blocked by unfinished tasks, or when T3 Code can't take it. Mode followup (a task in " +
        "Review or Done) starts a thread to ask about finished work, from the epic's branch while the code is only " +
        "there; the board never messages it.",
      inputSchema: {
        task: taskField,
        mode: z
          .enum(HANDOFF_MODES)
          .optional()
          .describe(
            "Defaults like get_handoff_prompt: plan for tasks in Backlog or without a plan, followup for a Done " +
              "task, else work.",
          ),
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
              "else to T3's setting.",
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        const task = services.tasks.summary(services.tasks.resolveId(args.task));
        const ref = `"${taskLabel(task)}"`;
        const mode: HandoffMode = args.mode ?? defaultHandoffMode(task);
        const problem = handoffModeError(task, mode);
        if (problem) throw new AppError("VALIDATION", problem);
        services.approvals.assertApproved(task.id);
        // Like Start planned: a task waiting on unfinished blockers would build on work that isn't there yet.
        if (task.blocked && mode === "work") {
          const by = task.blockedBy
            .filter((b) => b.status !== "done")
            .map((b) => taskLabel(b))
            .join(", ");
          throw new AppError(
            "CONFLICT",
            `${taskLabel(task)} is blocked by ${by}, which aren't Done yet. Start it once they are.`,
          );
        }
        // T3 Code runs on one of the user's machines, which Cortex isn't.
        throw new AppError("VALIDATION", `${T3_UNAVAILABLE}. ${fallback(ref)}`);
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
        "on its next get_task.",
      inputSchema: {
        task: taskField,
        text: z.string().trim().min(1).describe("The message, written to the agent working on the task."),
      },
    },
    (args) =>
      run(async () => {
        const task = services.tasks.summary(services.tasks.resolveId(args.task));
        // The thread is in a machine's T3 Code there, which answers for itself.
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
        // T3 shows it as the user's own message, so say who really sent it.
        const text = `From an orchestrating agent (sent through the board):\n\n${args.text}`;
        await ctx.integrations.messageT3Thread(thread, text);
        return textResult(`Sent to ${taskLabel(task)}'s thread: ${linkText(thread)}`);
      }),
  );
};
