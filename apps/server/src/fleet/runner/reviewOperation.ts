import { resolve } from "node:path";
import { implementingThread, REVIEW_TASK_OPERATION, taskLabel, type AgentHarness } from "@repo/contracts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import type { ThreadWorkspace } from "../../integrations/t3/t3.ts";
import {
  REVIEW_OUTPUT_SCHEMA,
  REVIEW_TIMEOUT_MS,
  ReviewOutput,
  type HeadlessReview,
  type RunHeadless,
} from "../../integrations/agents/headlessReview.ts";
import { machineWorktreeOf } from "../../integrations/reviewFallbacks.ts";
import { runAgentOperation, type AgentRunner } from "./agentOperation.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// A Cortex's board review of a task that runs here (ADR 0042): Cortex writes the prompt and picks the model, this
// machine runs its own headless reviewer in the task's worktree and answers what it found. The task's images come
// with it: written to a folder of the review's own, which the reviewer may read, and removed once it has finished.

/** The commit a worktree is at, or null when it holds anything uncommitted, which the reviewer reads too, or can't say. */
async function committedHead(runGit: RunGit, cwd: string): Promise<string | null> {
  try {
    const status = await runGit(["--no-optional-locks", "status", "--porcelain"], cwd);
    if (status.code !== 0 || status.stdout.trim()) return null;
    const head = await runGit(["rev-parse", "HEAD"], cwd);
    return head.code === 0 ? head.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * The top of the checkout `cwd` is in. A session is linked with the folder it was started in, which may be one below the
 * top, and a reviewer held to that folder sees neither the rest of the change nor git's own folder. `cwd` as it is when
 * it is the top already, or git can't say.
 */
async function checkoutTop(runGit: RunGit, cwd: string): Promise<string> {
  const found = await runGit(["rev-parse", "--show-prefix", "--show-toplevel"], cwd).catch(() => null);
  const [prefix, top] = found?.code === 0 ? found.stdout.split(/\r?\n/) : [];
  return prefix && top ? resolve(top) : cwd;
}

export function reviewTaskOperation(deps: {
  /** This machine, which the task's sessions here are linked with. */
  instanceId: string;
  runHeadless: RunHeadless;
  runGit: RunGit;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
  /** Where the task's thread in this machine's T3 Code works. */
  threadWorkspace: (link: NonNullable<ReturnType<typeof implementingThread>>) => Promise<ThreadWorkspace | null>;
  /** Where the images' folder is made; the system's temp folder by default. */
  tempDir?: () => string;
}): MachineOperation<typeof REVIEW_TASK_OPERATION.args> {
  return defineOperation({
    spec: REVIEW_TASK_OPERATION,
    async run({ args, signal, stillAllowed }): Promise<HeadlessReview> {
      const { task } = args.carried;
      const thread = implementingThread(task);
      const workspace = thread?.ref.machine?.id === deps.instanceId ? await deps.threadWorkspace(thread) : null;
      // The project's own folder is a clone nobody works in, on the default branch: a reviewer there would find no
      // change and pass the round unread.
      const worked = workspace?.worktreePath ?? machineWorktreeOf(task, deps.instanceId);
      if (!worked) {
        throw new Error(
          `${taskLabel(task)} has no worktree on this machine to review in: its work was done elsewhere, or its worktree was cleaned up`,
        );
      }
      const cwd = await checkoutTop(deps.runGit, worked);
      // The reviewer keeps its own runner, which holds Claude Code to the reviewer's argv byte for byte.
      const reviewer: AgentRunner = async (run) => {
        const { summary, findings, costUsd, usage } = await deps.runHeadless({
          provider: run.provider,
          cli: run.cli,
          cwd: run.cwd,
          prompt: run.prompt,
          model: run.model,
          effort: run.effort,
          // Outside the worktree: the reviewer is let read that folder too.
          ...(run.addDirs.length ? { addDirs: run.addDirs } : {}),
          // A stop or give-up of the task ends the reviewer, not only the job that waits for it.
          ...(run.signal ? { signal: run.signal } : {}),
          // It starts only while the task's start lease holds, checked right before its process (ADR 0048).
          ...(stillAllowed ? { beforeStart: stillAllowed } : {}),
        });
        return { output: { summary, findings }, costUsd, usage: usage ?? [] };
      };
      const before = await committedHead(deps.runGit, cwd);
      const { output, costUsd, usage } = await runAgentOperation(
        { agent: reviewer, cliFor: deps.cliFor, ...(deps.tempDir ? { tempDir: deps.tempDir } : {}) },
        {
          cwd,
          prompt: args.prompt,
          provider: args.provider,
          model: args.model,
          effort: args.effort,
          shape: "boardReviewer",
          timeoutMs: REVIEW_TIMEOUT_MS,
          what: "review",
          output: { jsonSchema: REVIEW_OUTPUT_SCHEMA, schema: ReviewOutput },
          images: args.images,
          signal,
        },
      );
      // Moved or edited under the reviewer, no one commit is what it read (mergeGate.ts merges only that one).
      const after = before && (await committedHead(deps.runGit, cwd));
      return { ...output, costUsd, usage, headSha: after === before ? before : null };
    },
  });
}
