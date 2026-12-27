import { z } from "zod";
import { AgentHarness } from "../providers/agentSessions.ts";
import { CarriedTask } from "../fleet/carriedTask.ts";
import { defineMachineOperation } from "../fleet/machineOperations.ts";
import { CliEffort } from "../providers/modelTiers.ts";
import { ReviewFindingInput } from "./reviews.ts";
import { ModelTokenUsage } from "../usage.ts";

// A Cortex's board review of a task that runs on a machine (ADR 0042): the change is in the task's worktree there, so
// the machine runs the headless reviewer and Cortex submits what it found, as for a review of its own.

/** The longest a board review may run on a machine, as one here may. */
const REVIEW_TIMEOUT_MS = 25 * 60_000;

/**
 * The most of a task's images, in bytes, that go to the machine with its review: the reviewer looks at screenshots, and
 * a task with more than this has the rest left out, which its prompt says.
 */
export const REVIEW_IMAGES_MAX_BYTES = 32 * 1024 * 1024;

/**
 * One of the task's images, which the machine writes to a folder of its own for the reviewer to open. The prompt names
 * it as `<MACHINE_IMAGE_PREFIX><id>`, which the machine turns into the file's path.
 */
export const ReviewImage = z.object({
  id: z.string().regex(/^[0-9a-zA-Z-]{8,64}$/),
  filename: z.string().max(200),
  mime: z.string(),
  /** The file's bytes, base64. */
  data: z.string(),
});
export type ReviewImage = z.infer<typeof ReviewImage>;

/**
 * The job id of a round's review on a machine: the same for every send of the round, so one sent again while it runs
 * there (Cortex restarted meanwhile) joins that review instead of starting a second.
 */
export const reviewJobId = (roundId: string): string => `review-${roundId}`;

export const REVIEW_TASK_OPERATION = defineMachineOperation({
  id: "review.task",
  agent: true,
  scopes: ["project"],
  args: z.object({
    /** The task, whose links name its sessions and threads on the machine: its worktree is where the newest ran. */
    carried: CarriedTask,
    provider: AgentHarness,
    /** As `--model` takes it; null keeps the CLI's default. */
    model: z.string().nullable(),
    effort: CliEffort.nullable(),
    /** The whole prompt, written on Cortex, which has the task and its review skill. */
    prompt: z.string().min(1),
    /** The task's images, up to `REVIEW_IMAGES_MAX_BYTES`, which the prompt names. */
    images: z.array(ReviewImage).default([]),
  }),
  timeoutMs: REVIEW_TIMEOUT_MS,
  // A round failed and reopened is sent under the same id: it is reviewed again, on the code as it is now.
  joinsRunningOnly: true,
});

/** What the machine's reviewer found, for Cortex to submit. */
export const MachineReview = z.object({
  summary: z.string(),
  findings: z.array(ReviewFindingInput),
  costUsd: z.number().nullable(),
  usage: z.array(ModelTokenUsage).default([]),
  /**
   * The commit it read: only when the worktree had nothing uncommitted and stayed at that commit until the reviewer
   * finished. Absent from a machine of before this was asked.
   */
  headSha: z.string().nullable().default(null),
});
export type MachineReview = z.infer<typeof MachineReview>;
