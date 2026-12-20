import {
  implementingThread,
  MachineReview,
  REVIEW_TASK_OPERATION,
  reviewJobId,
  taskLabel,
  type AgentHarness,
  type ReviewImage,
  type TaskSummary,
} from "@repo/contracts";
import type { ThreadWorkspace } from "../../integrations/t3.ts";
import {
  REVIEW_OUTPUT_SCHEMA,
  REVIEW_TIMEOUT_MS,
  ReviewOutput,
  type HeadlessReview,
  type RunHeadless,
} from "../../integrations/headlessReview.ts";
import { RunAbandonedError } from "../../sail/types.ts";
import { machineWorktreeOf, type MachineReviewJob } from "../../integrations/reviewFallbacks.ts";
import { runAgentOperation, type AgentRunner } from "./agentOperation.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";
import type { RemoteWork } from "../cortex/remoteWork.ts";

// A Cortex's board review of a task that runs here (ADR 0042): Cortex writes the prompt and picks the model, this
// machine runs its own headless reviewer in the task's worktree and answers what it found. The task's images come
// with it: written to a folder of the review's own, which the reviewer may read, and removed once it has finished.

export function reviewTaskOperation(deps: {
  /** This machine, which the task's sessions here are linked with. */
  instanceId: string;
  runHeadless: RunHeadless;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
  /** Where the task's thread in this machine's T3 Code works. */
  threadWorkspace: (link: NonNullable<ReturnType<typeof implementingThread>>) => Promise<ThreadWorkspace | null>;
  /** Where the images' folder is made; the system's temp folder by default. */
  tempDir?: () => string;
}): MachineOperation<typeof REVIEW_TASK_OPERATION.args> {
  return defineOperation({
    spec: REVIEW_TASK_OPERATION,
    async run({ args, signal }): Promise<HeadlessReview> {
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
      // The reviewer keeps its own runner, which holds Claude Code to the reviewer's argv byte for byte.
      const reviewer: AgentRunner = async (run) => {
        const { summary, findings, costUsd, usage } = await deps.runHeadless({
          provider: run.provider,
          cli: run.cli,
          cwd: run.cwd,
          prompt: run.prompt,
          budgetUsd: run.budgetUsd,
          model: run.model,
          effort: run.effort,
          // Outside the worktree: the reviewer is let read that folder too.
          ...(run.addDirs.length ? { addDirs: run.addDirs } : {}),
          // A stop or give-up of the task ends the reviewer, not only the job that waits for it.
          ...(run.signal ? { signal: run.signal } : {}),
        });
        return { output: { summary, findings }, costUsd, usage: usage ?? [] };
      };
      const { output, costUsd, usage } = await runAgentOperation(
        { agent: reviewer, cliFor: deps.cliFor, ...(deps.tempDir ? { tempDir: deps.tempDir } : {}) },
        {
          cwd,
          prompt: args.prompt,
          provider: args.provider,
          model: args.model,
          effort: args.effort,
          budgetUsd: args.budgetUsd,
          shape: "boardReviewer",
          timeoutMs: REVIEW_TIMEOUT_MS,
          what: "review",
          output: { jsonSchema: REVIEW_OUTPUT_SCHEMA, schema: ReviewOutput },
          images: args.images,
          signal,
        },
      );
      return { ...output, costUsd, usage };
    },
  });
}

/**
 * Cortex's side: runs the board review of a task that runs on a machine there (`ReviewFallbacks`' `reviewOn`), with the
 * task's images, under the round's job id so it runs once however often it is sent.
 */
export const reviewOnMachine =
  (remote: Pick<RemoteWork, "carried" | "taskless" | "bindTask">) =>
  async (
    machineId: string,
    task: TaskSummary,
    job: MachineReviewJob,
    round: { id: string; images: ReviewImage[] },
    /** Cortex's stop of the task (its stopper), which ends the review wherever it is. */
    signal?: AbortSignal,
  ): Promise<HeadlessReview> => {
    // Bound before the task is read for sending: a take-back, stop or change of it from here on ends the review.
    const bound = remote.bindTask(machineId, task.id, signal);
    const carried = await remote.carried(task.id, machineId);
    const answer = await remote.taskless(
      machineId,
      // A folder project's folder, so a machine that has no copy of it yet makes one there (folderTarget).
      {
        scope: "project",
        projectId: task.projectId,
        ...(carried.project.remote === null && carried.project.folder ? { project: carried.project } : {}),
      },
      REVIEW_TASK_OPERATION,
      { carried, ...job, images: round.images },
      // Sent again after a restart of Cortex, it joins the review the machine is running. Fenced as a run of the task:
      // a stop or move of it while the review is on its way sends nothing more, and the machine refuses it.
      { jobId: reviewJobId(round.id), taskId: task.id, bound, ...(signal ? { signal } : {}) },
    );
    // Stopped while the machine answered, with nothing left there for the stop to end: the owner said no to this review.
    if (bound.stopped()) throw new RunAbandonedError(`${taskLabel(task)} was stopped`);
    return MachineReview.parse(answer);
  };
