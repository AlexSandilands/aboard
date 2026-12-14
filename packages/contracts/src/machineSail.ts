import { z } from "zod";
import { SailEngineSettings, SailRun, SailSetting } from "./sail.ts";
import { AutomationVariables } from "./automationVariables.ts";
import { MachineConnection } from "./fleet.ts";
import { CopiedProject } from "./workingCopies.ts";
import { MachineRepoPrs } from "./repoPrReview.ts";
import { SailWork } from "./workPlace.ts";

// Sail on a connected machine (docs/features/fleet.md#sail-on-the-machine): a runner runs the same
// engine over the tasks it holds, by the board's automations and switches, which the board sends it. Its limits are
// its own, set on the board per machine.

/** `PUT`: what the board's Sail is, for the machine to run by. */
export const FLEET_SAIL_PATH = "/fleet/sail";

/** The engine settings that are each machine's own: how much runs there, and when. */
export const SailLimits = SailEngineSettings.pick({
  maxConcurrent: true,
  dailyRunCap: true,
  dailySpendCapUsd: true,
  quietHours: true,
});
export type SailLimits = z.infer<typeof SailLimits>;

export const SAIL_LIMIT_KEYS = ["maxConcurrent", "dailyRunCap", "dailySpendCapUsd", "quietHours"] as const;

/** The limits in a full set of engine settings. */
export const limitsOf = (engine: SailLimits): SailLimits => ({
  maxConcurrent: engine.maxConcurrent,
  dailyRunCap: engine.dailyRunCap,
  dailySpendCapUsd: engine.dailySpendCapUsd,
  quietHours: engine.quietHours,
});

/**
 * `PUT /api/sail/fleet/:id/limits`: a machine's limits, partially. `reset` drops them, and the machine goes
 * back to the board's own.
 */
export const UpdateSailLimitsInput = SailLimits.extend({
  quietHours: SailLimits.shape.quietHours.partial(),
})
  .partial()
  .extend({ reset: z.literal(true).optional() });
export type UpdateSailLimitsInput = z.infer<typeof UpdateSailLimitsInput>;

/**
 * One of the board's custom automations as a machine gets it. `machineId` is the instance id of the machine a
 * scheduled automation is pinned to, so the runner can tell whether it is its own; null when it isn't pinned.
 */
export const MachineCustomAutomation = z.looseObject({
  id: z.string(),
  machineId: z.string().nullable().optional(),
});
export type MachineCustomAutomation = z.infer<typeof MachineCustomAutomation>;

/**
 * `PUT /fleet/sail`. The board's switches and config by its own project ids, which the runner maps to its
 * own; the engine settings with this machine's limits laid in; the custom automations; and Pause Sail. `revision`
 * names what was sent, and the runner answers with it once it has taken it, so the board can tell what has arrived.
 */
export const MachineSailConfig = z.object({
  revision: z.string().min(1),
  paused: z.boolean(),
  engine: SailEngineSettings,
  settings: z.array(SailSetting),
  custom: z.array(MachineCustomAutomation),
  /**
   * Projects a scheduled automation pinned to the machine runs in: the runner clones the ones it doesn't have, as it
   * does for a hand-over.
   */
  projects: z.array(CopiedProject).default([]),
  /**
   * Where an automation paused itself after failing in a row, by the board's project id. The board counts the
   * failures, the machine's replayed runs included, so the pause is lifted in one place.
   */
  autoPaused: z.array(z.object({ automation: z.string(), projectId: z.string() })).default([]),
  /**
   * The values custom automations read (`{{vars.<name>}}`): the board's, and each project's own by the board's id.
   * Without them an automation that names one runs nowhere on the machine.
   */
  variables: z
    .object({ board: AutomationVariables, projects: z.record(z.string(), AutomationVariables) })
    .default({ board: [], projects: {} }),
  /**
   * What the scheduled automations pinned to the machine already did on the board, so a slot or a check item done
   * there isn't done again after the pin. Dedupe keys name the board's project ids; the runner maps them to its own.
   */
  history: z.array(SailRun).default([]),
  /**
   * Task-less runs of the automations pinned to the machine that the board retried (the machine's own, or history it
   * was sent): the runner retires their keys too, so its engine acts on the work again. A held task's runs are
   * retried through its edits instead.
   */
  retried: z.array(z.string()).default([]),
  /**
   * The work without a task that is this machine's, by the board's project ids (ADR 0032). Only a cloud server says it,
   * and then the machine acts on nothing else without a task, whatever an automation's `machineId` says. Absent from a
   * board on a computer, whose machines go by that.
   */
  work: z.array(SailWork).optional(),
  /** For each project in `work` whose other people's PRs the machine reviews, what only the board knows of them. */
  otherPrs: z.array(MachineRepoPrs).default([]),
  /** The board has the approval gate (approvals.ts): the machine starts no task the owner hasn't approved. */
  approvals: z.boolean().default(false),
});
export type MachineSailConfig = z.infer<typeof MachineSailConfig>;

export const MachineSailAck = z.object({ revision: z.string() });
export type MachineSailAck = z.infer<typeof MachineSailAck>;

/** A connected machine in the Sail settings: its limits and whether it has the board's latest word. */
export const SailMachine = z.object({
  id: z.string(),
  name: z.string(),
  connection: MachineConnection,
  /** Whether it runs Sail for the tasks it holds; false for a runner from before that, null until it answers. */
  runsSail: z.boolean().nullable(),
  limits: SailLimits,
  /** False while it goes by the board's own limits. */
  ownLimits: z.boolean(),
  /** It has taken everything the board last changed: switches, automations, limits and Pause Sail. */
  synced: z.boolean(),
  /** Whether Pause Sail, as it stands on the board, has reached it; null until it has answered since the board started. */
  pauseDelivered: z.boolean().nullable(),
  /** Its runs going now and started today, as the board has seen them. */
  activeRuns: z.number().int(),
  runsToday: z.number().int(),
});
export type SailMachine = z.infer<typeof SailMachine>;
