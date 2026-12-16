import { z } from "zod";
import { RUN_HERE, RunOn } from "./runOn.ts";
import type { MachineWaitReason } from "./machineWait.ts";

// Where a cloud server's work without a task runs (docs/features/cortex.md#work-without-a-task, ADR 0032): Orchestrate's
// look over a project, a custom automation, the review of other people's pull requests. A server on a computer runs its
// own, so none of this applies there.

/** One automation in one project: what is given to a machine, and to one machine at a time. */
export const SailWork = z.object({ automation: z.string(), projectId: z.string() });
export type SailWork = z.infer<typeof SailWork>;

export interface ResolvedWorkPlace {
  /** The connected machine the work runs on; null while nobody chose one. */
  machineId: string | null;
  /** Whose choice it is: the automation's own (there), or the project's Runs on. */
  source: "automation" | "project" | null;
}

/**
 * Where an automation's work without a task runs in a project: the machine picked for the automation, else the
 * project's. A machine no longer connected (`known` says which are) counts as no choice, as for a task; so does "here",
 * since a cloud server runs nothing.
 */
export function resolveWorkPlace(
  automationRunOn: string | null | undefined,
  projectRunOn: string | null | undefined,
  known: (machineId: string) => boolean,
): ResolvedWorkPlace {
  const usable = (value: string | null | undefined): value is string => !!value && value !== RUN_HERE && known(value);
  if (usable(automationRunOn)) return { machineId: automationRunOn, source: "automation" };
  if (usable(projectRunOn)) return { machineId: projectRunOn, source: "project" };
  return { machineId: null, source: null };
}

/**
 * Why the work doesn't run now. `no-machine`: none is chosen. `no-repository`: the project has no repository address, so
 * no machine can have a clone of it and there is none to choose. `letting-go`: the machine it ran on hasn't said it let go
 * of it, so the new one hasn't been given it. The rest are the machine's own (machineWait.ts).
 */
export const WORK_WAIT_REASONS = [
  "no-machine",
  "no-repository",
  "letting-go",
  "not-for-board",
  "offline",
  "update",
  "not-set-up",
  "signed-out",
  "t3",
  "no-provider",
] as const satisfies readonly ("no-machine" | "no-repository" | "letting-go" | MachineWaitReason)[];
export const WorkWaitReason = z.enum(WORK_WAIT_REASONS);
export type WorkWaitReason = z.infer<typeof WorkWaitReason>;

/** What the Sail page says where no machine is chosen. */
export const CHOOSE_A_MACHINE = "Choose a machine";

/**
 * What work without a task says in a project whose tasks run on Any machine: it doesn't follow that choice (ADR 0039),
 * so it needs a machine of its own.
 */
export const ANY_MACHINE_IS_FOR_TASKS = "Choose a machine for it: Any machine picks one only for tasks";

/** What it says of a project no machine can be chosen for: the General project, or one added without its address. */
export const NO_REPOSITORY = "No repository, so no machine can work on it";

/** What it says of a project keyed by a folder on a machine that was removed (cortex.md#projects-by-machine-and-folder). */
export const MACHINE_REMOVED = "Its folder's machine was removed: choose a folder on another machine in its settings";

export const WorkWait = z.object({
  reason: WorkWaitReason,
  /** The sentence that says so, with no full stop. */
  detail: z.string(),
});
export type WorkWait = z.infer<typeof WorkWait>;

/** Where one automation's work runs in one project, and why it doesn't now (`GET /api/sail/places`). */
export const SailPlace = SailWork.extend({
  /** Whether the automation is on there (in Preview too, or only in one of its epics). */
  on: z.boolean(),
  machineId: z.string().nullable(),
  machineName: z.string().nullable(),
  source: z.enum(["automation", "project"]).nullable(),
  /** The machine picked for this automation (in this project, for Orchestrate), whatever it resolves to. */
  picked: z.string().nullable(),
  wait: WorkWait.nullable(),
  /** The machine's time zone, by which its schedules and quiet hours go; null until it has said. */
  timeZone: z.string().nullable(),
  /** When its schedule is next due, by that machine's clock; null for one that has none, or that is off here. */
  nextAt: z.string().nullable(),
});
export type SailPlace = z.infer<typeof SailPlace>;

/** `PUT /api/sail/orchestrate/:projectId/machine`: null follows the project's Runs on again. */
export const SetOrchestrateMachineInput = z.object({ machineId: RunOn.nullable() });
export type SetOrchestrateMachineInput = z.infer<typeof SetOrchestrateMachineInput>;
