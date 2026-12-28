import { z } from "zod";
import { ANY_MACHINE, machineListOf, RUN_HERE, RunOn, type MachineList } from "./runOn.ts";
import type { MachineWaitReason } from "./machineWait.ts";

// Where a cloud server's work without a task runs (docs/features/cortex.md#work-without-a-task, ADRs 0032, 0044):
// Orchestrate's look over a project, a custom automation, the review of other people's pull requests. The server decides
// each run and sends it to a machine: a named one, or on Any machine the one it picks for that run. A server on a
// computer runs its own, so none of this applies there.

/** One automation in one project. */
export const SailWork = z.object({ automation: z.string(), projectId: z.string() });
export type SailWork = z.infer<typeof SailWork>;

export interface ResolvedWorkPlace {
  /** The connected machine named for the work; null for Any machine, and while nobody chose one. */
  machineId: string | null;
  /** The choice is Any machine, or a list: each run picks its own (ADR 0044). */
  any: boolean;
  /** The choice is a list: each run's pick keeps to it (ADR 0054). Absent for any other choice. */
  list?: MachineList;
  /** Whose choice it is: the automation's own (there), or the project's Runs on. */
  source: "automation" | "project" | null;
}

/**
 * Where an automation's work without a task runs in a project: the machine picked for the automation, else the
 * project's; either may be Any machine or a list. A machine no longer connected (`known` says which are)
 * counts as no choice, as for a task; so does "here", since a cloud server runs nothing.
 */
export function resolveWorkPlace(
  automationRunOn: string | null | undefined,
  projectRunOn: string | null | undefined,
  known: (machineId: string) => boolean,
): ResolvedWorkPlace {
  const usable = (value: string | null | undefined): value is string =>
    !!value && value !== RUN_HERE && (value === ANY_MACHINE || machineListOf(value) !== null || known(value));
  const choice = (value: string, source: "automation" | "project"): ResolvedWorkPlace => {
    const list = machineListOf(value);
    if (list) return { machineId: null, any: true, source, list };
    return value === ANY_MACHINE ? { machineId: null, any: true, source } : { machineId: value, any: false, source };
  };
  if (usable(automationRunOn)) return choice(automationRunOn, "automation");
  if (usable(projectRunOn)) return choice(projectRunOn, "project");
  return { machineId: null, any: false, source: null };
}

/**
 * Why the work doesn't run now. `no-machine`: none is chosen. `no-repository`: the project has no repository address, so
 * no machine can have a clone of it and there is none to choose. `none-free`: on Any machine, no machine can take it now
 * (the pick's reason says why). `left-out`: the project is a folder on a machine that the automation's or the task's list leaves out
 * (ADR 0054), so there is nowhere it may run. `letting-go`: a machine that ran it by itself before ADR 0044 hasn't said it let go of it yet.
 * The rest are the named machine's own (machineWait.ts).
 */
export const WORK_WAIT_REASONS = [
  "no-machine",
  "no-repository",
  "none-free",
  "left-out",
  "letting-go",
  "not-taking-work",
  "offline",
  "update",
  "not-set-up",
  "signed-out",
  "t3",
  "no-provider",
  "updating",
] as const satisfies readonly (
  | "no-machine"
  | "no-repository"
  | "none-free"
  | "left-out"
  | "letting-go"
  | MachineWaitReason
)[];
export const WorkWaitReason = z.enum(WORK_WAIT_REASONS);
export type WorkWaitReason = z.infer<typeof WorkWaitReason>;

/** What the Automations page says where no machine is chosen. */
export const CHOOSE_A_MACHINE = "Choose a machine";

/** What it says of a project no machine can be chosen for: the General project, or one added without its address. */
export const NO_REPOSITORY = "No repository, so no machine can work on it";

/** What it says of a project keyed by a folder on a machine that was removed (cortex.md#projects-by-machine-and-folder). */
export const MACHINE_REMOVED = "Its folder's machine was removed: choose a folder on another machine in its settings";

/** What it says of one whose folder is on a machine the automation's own list, or the task's, leaves out (`left-out`). */
export const folderLeftOut = (machine: string, what: "automation" | "task" = "automation"): string =>
  `Its folder is on ${machine}, which this ${what} isn't allowed to run on`;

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
  /**
   * The machine named for it; on Any machine, the one a run would pick now. Null while none is chosen, or none could
   * take it.
   */
  machineId: z.string().nullable(),
  machineName: z.string().nullable(),
  /** The choice is Any machine: each run picks its own, so `machineId` is only today's pick. */
  any: z.boolean(),
  /** The list of machines in words ("Engine or Bridge"), when that is what each run picks from. */
  list: z.string().optional(),
  /** The board's machines a run may ever go to, when it picks: those the list allows, without any kept for picked tasks or off. */
  among: z.array(z.string()).optional(),
  source: z.enum(["automation", "project"]).nullable(),
  /** The machine picked for this automation (in this project, for Orchestrate), whatever it resolves to; `any` and a list too. */
  picked: z.string().nullable(),
  wait: WorkWait.nullable(),
  /** The board's time zone, which its schedules go by; null while the board has none (the server's own clock). */
  timeZone: z.string().nullable(),
  /** When its schedule is next due, by the board's clock; null for one that has none, or that is off here. */
  nextAt: z.string().nullable(),
});
export type SailPlace = z.infer<typeof SailPlace>;

/** `PUT /api/sail/orchestrate/:projectId/machine`: a machine's id, `any` or a list; null follows the project's Runs on again. */
export const SetOrchestrateMachineInput = z.object({ machineId: RunOn.nullable() });
export type SetOrchestrateMachineInput = z.infer<typeof SetOrchestrateMachineInput>;
