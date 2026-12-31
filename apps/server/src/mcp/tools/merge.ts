import { MergeMethod, taskField, actorField } from "@repo/contracts";
import { z } from "zod";
import { run, taskResult, type ToolRegistrar } from "../shared.ts";

/**
 * merge_task_pr: the one way an agent merges a task's pull request, into the task's target branch
 * (docs/features/github-prs.md#merge_task_pr). Sail's Merge ready PRs merges flagged tasks through the same mergeTaskPr.
 */
export const registerMergeTools: ToolRegistrar = (server, { services, ctx, actor, passedOn }) => {
  server.registerTool(
    "merge_task_pr",
    {
      title: "Merge a task's pull request into its target branch",
      description:
        "Merge the one open pull request linked to a task into the task's target branch (get_task's Target line, else the " +
        "repository's default branch), then move the task to Done. Only for a task that never checks with the user (update_task checkWithUser: never, set only once the user has " +
        "said so). The board refuses, with the reason, unless the user has approved the task, it is in Review and its PR is open, in the project's own repository, goes into " +
        "that branch, has no local review still going or blocking/major findings open, no Sail review or fix " +
        "running and none of Sail's review points left to fix, no changes requested, checks passing, and merges " +
        "cleanly. With no checks reported, that counts as passing 10 minutes after the push, or about 1 minute in a " +
        "repository with no CI: the refusal and get_task's PR line say when. It also refuses while anything else is at work " +
        "on the task: another agent, a Sail run (on any of the user's machines too), a hand-over to a machine or " +
        "another merge; it names it, so merge once that has finished. Pass self with every id you linked yourself to " +
        "the task by (your session id and, in T3 Code, your thread id too), or your own turn counts as an agent at work. A PR " +
        "merged meanwhile from elsewhere just moves the task to Done. A refusal is not an error to work " +
        "around: fix what it names, wait, or leave the merge to the user. Never merge with gh or git instead. You choose which task's PR to merge and when: merge one at a time and let " +
        "the others catch up, so they don't conflict. Where the user has switched on Sail's Merge ready PRs, " +
        "Sail merges those tasks by itself once this same check passes, those that go into the default branch only " +
        "with Into main on too, so you needn't call it. An integration epic's tasks aren't merged with this: Sail merges " +
        "them into the epic's branch. " +
        "method defaults to one the repository allows.",
      inputSchema: {
        task: taskField,
        method: MergeMethod.optional().describe("squash, merge or rebase. Omit it to use one the repository allows."),
        self: z
          .array(z.string())
          .max(10)
          .optional()
          .describe(
            "Every id you linked yourself to the task by: your session id and, in T3 Code, your T3 thread id too. " +
              "Your own work isn't counted as an agent at work on it. Only ever your own: another agent's id would " +
              "merge under its feet.",
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        const merged = await ctx.integrations.mergeTaskPr(
          services.tasks.resolveId(args.task),
          { method: args.method, self: args.self },
          actor(args.actor),
        );
        return taskResult(
          ctx,
          merged.task.id,
          merged.alreadyMerged
            ? `PR #${merged.number} (${merged.url}) was merged already, from elsewhere; the task is Done.`
            : `Merged PR #${merged.number} (${merged.url}) into ${merged.base} with a ${merged.method} merge.`,
          { closing: true, passedOn },
        );
      }),
  );
};
