import { z } from "zod";
import { CopiedProject } from "./copiedProject.ts";

// Apart from machineJobs.ts, which carries tasks: the modules that define operations are imported by the task
// schemas, and would otherwise import them back.

/**
 * Where a task-less job runs on the machine: its user's home folder, or its checkout of one of the board's projects
 * (named by the board's id for it). A machine with no checkout of that project refuses the job.
 */
export const MachineOperationTarget = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("machine") }),
  z.object({
    scope: z.literal("project"),
    projectId: z.string().min(1),
    /**
     * A project keyed by a folder on this machine (cortex.md#projects-by-machine-and-folder), as carried work sends it:
     * a machine that hasn't run one of its tasks yet has no copy of it, and makes one at that folder.
     */
    project: CopiedProject.optional(),
  }),
]);
export type MachineOperationTarget = z.infer<typeof MachineOperationTarget>;

/** The `kind` of a task-less job: one of the operations the machine knows, by its id. */
export const MACHINE_OPERATION_KIND = "operation";
/** The longest a task-less job may run, whatever its operation asks. */
export const MAX_OPERATION_TIMEOUT_MS = 60 * 60_000;

/**
 * `POST /fleet/jobs` for work that belongs to no task (docs/features/fleet.md#jobs-without-a-task): a
 * project's clone, a prerequisite's fix, a project's checks. The board names an operation the machine has
 * registered and its arguments, never a command line; the machine checks both before anything runs. Sent only to a
 * machine with `tasklessJobs`.
 */
export const MachineOperationRequest = z.object({
  id: z.string().min(1),
  kind: z.literal(MACHINE_OPERATION_KIND),
  target: MachineOperationTarget,
  operation: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
    .max(100),
  args: z.record(z.string(), z.unknown()).default({}),
  /** When the machine stops it, killing everything it started. */
  timeoutMs: z.number().int().positive().max(MAX_OPERATION_TIMEOUT_MS),
  /**
   * For an operation that carries a task (its review): the task's fence count Cortex sent it under. The machine refuses
   * it once told of a stop or loss of the task at a higher count (fleet.md#the-dispatch-fence).
   */
  fence: z.number().int().nonnegative().optional(),
});
export type MachineOperationRequest = z.infer<typeof MachineOperationRequest>;

/**
 * What both sides know of an operation: its id, where it may run, the arguments it takes and how long it may run.
 * The board checks the arguments before it sends them and the machine again before it runs them; the machine pairs
 * each one with what it does (`fleet/runner/operations.ts`).
 */
export interface MachineOperationSpec<Args extends z.ZodType = z.ZodType> {
  id: string;
  scopes: ReadonlyArray<MachineOperationTarget["scope"]>;
  args: Args;
  /** How long it may run unless the board asks for less; at most MAX_OPERATION_TIMEOUT_MS. */
  timeoutMs: number;
  /**
   * Sent again under the id of a job the machine still has, it joins that job only while it runs; a finished one is
   * started afresh. For work the board sends under a fixed id, whose finished outcome may be stale by the next send.
   */
  joinsRunningOnly?: boolean;
  /**
   * It runs an agent: the machine counts one more at work while it goes, and the board asks the machine again as it
   * starts and as it ends.
   */
  agent?: true;
  /**
   * Taken by a machine that starts nothing new until its server has restarted (ADRs 0057, 0058): only for a short look,
   * which changes nothing there, holds the restart up for a moment and loses nothing when cut off.
   */
  whileUpdating?: true;
}

export const defineMachineOperation = <Args extends z.ZodType>(
  spec: MachineOperationSpec<Args>,
): MachineOperationSpec<Args> => spec;
