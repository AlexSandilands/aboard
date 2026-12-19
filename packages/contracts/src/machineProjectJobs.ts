import { z } from "zod";
import { CopiedProject } from "./workingCopies.ts";

// Apart from the other jobs (machineJobs.ts), which the board's own schemas read: this one names a copied project.

/**
 * The `kind`s of work in a project with no held task, which a cloud server's Sail has a machine do (ADR 0032): an agent,
 * a custom automation's command or its script. Sent only to a machine with `projectWork`.
 */
export const MachineProjectJobKind = z.enum(["project-run", "project-shell", "project-script"]);
export type MachineProjectJobKind = z.infer<typeof MachineProjectJobKind>;

/**
 * `POST /fleet/jobs` for such work. It runs in the machine's folder for the project, or in a worktree or an empty folder
 * of its own for an agent; the machine refuses a project that isn't set up there, but
 * a board's own runner clones it first. An agent's job has its run's id.
 */
export const MachineProjectJobRequest = z.object({
  id: z.string().min(1),
  kind: MachineProjectJobKind,
  /** The board's project, as a hand-over names it: one with no repository is made there when it has none yet. */
  project: CopiedProject,
  /**
   * The task a run carries (ADR 0042), which the machine has no copy of: a stop, give-up or clean of the task finds the
   * job by it.
   */
  taskId: z.string().optional(),
  /**
   * With `taskId`: the task's fence count on Cortex when this set out. A machine told since that it lost the task or
   * that the task was stopped, at a higher count, refuses it (fleet.md#the-dispatch-fence).
   */
  fence: z.number().int().nonnegative().optional(),
  params: z.unknown(),
});
export type MachineProjectJobRequest = z.infer<typeof MachineProjectJobRequest>;
