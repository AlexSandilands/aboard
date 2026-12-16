import { z } from "zod";
import { AgentHarness } from "./agentSessions.ts";
import { CarriedTask } from "./carriedTask.ts";
import { defineMachineOperation } from "./machineOperations.ts";
import { CliEffort } from "./modelTiers.ts";
import { ReviewFindingInput } from "./reviews.ts";
import { TokenUsage } from "./usage.ts";

// A Cortex's board review of a task that runs on a machine (ADR 0042): the change is in the task's worktree there, so
// the machine runs the headless reviewer and Cortex submits what it found, as for a review of its own.

/** The longest a board review may run on a machine, as one here may. */
const REVIEW_TIMEOUT_MS = 25 * 60_000;

export const REVIEW_TASK_OPERATION = defineMachineOperation({
  id: "review.task",
  scopes: ["project"],
  args: z.object({
    /** The task, whose links name its sessions and threads on the machine: its worktree is where the newest ran. */
    carried: CarriedTask,
    provider: AgentHarness,
    /** As `--model` takes it; null keeps the CLI's default. */
    model: z.string().nullable(),
    effort: CliEffort.nullable(),
    budgetUsd: z.number().positive(),
    /** The whole prompt, written on Cortex, which has the task and its review skill. */
    prompt: z.string().min(1),
  }),
  timeoutMs: REVIEW_TIMEOUT_MS,
});

/** What the machine's reviewer found, for Cortex to submit. */
export const MachineReview = z.object({
  summary: z.string(),
  findings: z.array(ReviewFindingInput),
  costUsd: z.number().nullable(),
  usage: z.array(z.object({ model: z.string().nullable(), tokens: TokenUsage })).default([]),
});
export type MachineReview = z.infer<typeof MachineReview>;
