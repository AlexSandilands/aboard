import { z } from "zod";
import { CopiedProject } from "./copiedProject.ts";
import { T3ThreadRef, TaskSummary } from "../schemas.ts";

// What a Cortex sends a machine with work on one of its tasks (ADR 0042): the machine keeps no copy of the task, so
// the work comes with it. A snapshot, as Cortex had the task when it sent the work: an agent there reads it fresh with
// get_task, which goes to Cortex.

export const CarriedTask = z.object({
  /**
   * The task as Cortex has it: its title, labels, links (its threads and sessions), epic integration branch and the
   * picks that decide its model. Its `projectId` is Cortex's; the machine works in its own folder for `project`.
   */
  task: TaskSummary,
  /** Cortex's project, as a job without a task names it, which the machine finds its own folder for. */
  project: CopiedProject,
});
export type CarriedTask = z.infer<typeof CarriedTask>;

/**
 * The task as any machine can read it. One from before a yes could be passed on (ADR 0056) knows no `passed_on` and would
 * refuse the whole task, and with it every start, stop and hand-over of it. So it goes as `spoken`, the same yes in words
 * every version has: approved all the same. Nothing on a machine says who passed it on; `get_task` asks Cortex.
 */
export function asCarried(task: TaskSummary): TaskSummary {
  if (task.gate?.approval?.how !== "passed_on") return task;
  const { agent: _agent, ...approval } = task.gate.approval;
  return { ...task, gate: { ...task.gate, approval: { ...approval, how: "spoken" } } };
}

/**
 * The thread a machine started in its own T3 Code for a carried task, which Cortex links on the task: the machine has no
 * copy to link it on. `followUp` when the thread is to ask about finished work (`isFollowUpThread`).
 */
export const CarriedThread = z.object({
  thread: T3ThreadRef,
  followUp: z.boolean().default(false),
});
export type CarriedThread = z.infer<typeof CarriedThread>;
