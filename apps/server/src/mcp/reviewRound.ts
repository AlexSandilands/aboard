import { reviewLoopInstructions, taskLabel, type TaskDetail } from "@repo/contracts";
import type { Services } from "../services/types.ts";

/** The loop instructions for the task's open round, or null when no round is waiting for a reviewer. */
export function openRoundInstructions(services: Services, taskId: string): string | null {
  const latest = services.reviews.list(taskId).at(-1);
  if (!latest || (latest.status !== "pending" && latest.status !== "stalled")) return null;
  const task = services.tasks.summary(taskId);
  return reviewLoopInstructions({
    task,
    round: latest.round,
    // The summary counts the current cycle's rounds, this open one included.
    cycleRound: task.review?.round ?? 1,
    maxRounds: task.review?.maxRounds ?? services.settings.get().reviewMaxRounds,
    skill: services.reviews.briefSkillFor(taskId),
    modelLine: services.reviews.modelLineFor(taskId),
  });
}

/** get_task's note on a round still waiting for its reviewer, addressed to both sides. */
export function openRoundPointer(task: TaskDetail): string | null {
  const latest = task.reviews.at(-1);
  if (task.status !== "review" || !latest || (latest.status !== "pending" && latest.status !== "stalled")) return null;
  const ref = `"${taskLabel(task)}"`;
  return [
    `Review round ${latest.round} is waiting for its reviewer.`,
    `- If you are the reviewer: review and record your findings with submit_review(task: ${ref}, round: ${latest.round}, ...).`,
    `- If you implemented this task and no reviewer is running: call start_review(${ref}) for the review loop and the reviewer brief.`,
  ].join("\n");
}
