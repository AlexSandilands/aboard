import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachmentExtension,
  implementingThread,
  MACHINE_IMAGE_PREFIX,
  MachineReview,
  REVIEW_TASK_OPERATION,
  reviewJobId,
  taskLabel,
  type AgentHarness,
  type ReviewImage,
  type TaskSummary,
} from "@repo/contracts";
import type { ThreadWorkspace } from "../t3.ts";
import type { HeadlessReview, RunHeadless } from "../headlessReview.ts";
import { machineWorktreeOf, type MachineReviewJob } from "../reviewFallbacks.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";
import type { RemoteWork } from "./remoteWork.ts";

// A Cortex's board review of a task that runs here (ADR 0042): Cortex writes the prompt and picks the model, this
// machine runs its own headless reviewer in the task's worktree and answers what it found. The task's images come
// with it: written to a folder of the review's own, which the reviewer may read, and removed once it has finished.

/** Writes the review's images to a new folder and names each in the prompt by its path there. */
function withImages(
  prompt: string,
  images: readonly ReviewImage[],
  tempDir: string,
): { prompt: string; dir: string | null } {
  if (images.length === 0) return { prompt, dir: null };
  const dir = mkdtempSync(join(tempDir, "review-images-"));
  const paths = new Map<string, string>();
  for (const image of images) {
    // By its id, never the name it was pasted with: the id is checked, the name could be anything.
    const path = join(dir, `${image.id}.${attachmentExtension(image.mime) ?? "img"}`);
    writeFileSync(path, Buffer.from(image.data, "base64"));
    paths.set(image.id, path);
  }
  const pattern = new RegExp(`${MACHINE_IMAGE_PREFIX}([0-9a-zA-Z-]{8,64})`, "g");
  return { prompt: prompt.replace(pattern, (whole, id: string) => paths.get(id) ?? whole), dir };
}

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
      const { prompt, dir } = withImages(args.prompt, args.images, (deps.tempDir ?? tmpdir)());
      try {
        return await deps.runHeadless({
          provider: args.provider,
          cli: deps.cliFor(args.provider),
          cwd,
          prompt,
          budgetUsd: args.budgetUsd,
          model: args.model,
          effort: args.effort,
          // Outside the worktree: the reviewer is let read that folder too.
          ...(dir ? { addDirs: [dir] } : {}),
        });
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    },
  });
}

/**
 * Cortex's side: runs the board review of a task that runs on a machine there (`ReviewFallbacks`' `reviewOn`), with the
 * task's images, under the round's job id so it runs once however often it is sent.
 */
export const reviewOnMachine =
  (remote: Pick<RemoteWork, "carried" | "taskless">) =>
  async (
    machineId: string,
    task: TaskSummary,
    job: MachineReviewJob,
    round: { id: string; images: ReviewImage[] },
  ): Promise<HeadlessReview> => {
    const carried = await remote.carried(task.id, machineId);
    const answer = await remote.taskless(
      machineId,
      { scope: "project", projectId: task.projectId },
      REVIEW_TASK_OPERATION,
      { carried, ...job, images: round.images },
      // Sent again after a restart of Cortex, it joins the review the machine is running.
      { jobId: reviewJobId(round.id) },
    );
    return MachineReview.parse(answer);
  };
