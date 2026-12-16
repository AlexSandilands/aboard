import { implementingThread, REVIEW_TASK_OPERATION, taskLabel, type AgentHarness } from "@repo/contracts";
import type { ThreadWorkspace } from "../t3.ts";
import type { HeadlessReview, RunHeadless } from "../headlessReview.ts";
import { machineWorktreeOf } from "../reviewFallbacks.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// A Cortex's board review of a task that runs here (ADR 0042): Cortex writes the prompt and picks the model, this
// machine runs its own headless reviewer in the task's worktree and answers what it found.

export function reviewTaskOperation(deps: {
  /** This machine, which the task's sessions here are linked with. */
  instanceId: string;
  runHeadless: RunHeadless;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
  /** Where the task's thread in this machine's T3 Code works. */
  threadWorkspace: (link: NonNullable<ReturnType<typeof implementingThread>>) => Promise<ThreadWorkspace | null>;
}): MachineOperation<typeof REVIEW_TASK_OPERATION.args> {
  return defineOperation({
    spec: REVIEW_TASK_OPERATION,
    async run({ args }): Promise<HeadlessReview> {
      const { task } = args.carried;
      const thread = implementingThread(task);
      const workspace = thread?.ref.machine?.id === deps.instanceId ? await deps.threadWorkspace(thread) : null;
      // The project's own folder is a clone nobody works in, on the default branch: a reviewer there would find no
      // change and pass the round unread.
      const cwd = workspace?.worktreePath ?? machineWorktreeOf(task, deps.instanceId);
      if (!cwd) {
        throw new Error(
          `${taskLabel(task)} has no worktree on this machine to review in: its work was done elsewhere, or its worktree was cleaned up`,
        );
      }
      return deps.runHeadless({
        provider: args.provider,
        cli: deps.cliFor(args.provider),
        cwd,
        prompt: args.prompt,
        budgetUsd: args.budgetUsd,
        model: args.model,
        effort: args.effort,
      });
    },
  });
}
