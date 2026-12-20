import {
  MachineReview,
  REVIEW_TASK_OPERATION,
  reviewJobId,
  taskLabel,
  type ReviewImage,
  type TaskSummary,
} from "@repo/contracts";
import type { HeadlessReview } from "../../integrations/agents/headlessReview.ts";
import type { MachineReviewJob } from "../../integrations/reviewFallbacks.ts";
import { RunAbandonedError } from "../../sail/types.ts";
import type { RemoteWork } from "./remoteWork.ts";

// Cortex's end of a board review of a task that runs on a machine (ADR 0042): the machine's end is
// fleet/runner/reviewOperation.ts.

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
