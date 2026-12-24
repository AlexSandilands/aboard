import { z } from "zod";
import { SailEngineSettings } from "../sail/sail.ts";
import { SAIL_LIMIT_KEYS, SailLimits } from "../sail/sailLimits.ts";
import { MachineConnection } from "./fleet.ts";

// Sail on a connected machine (docs/features/fleet.md#sail-on-the-machine): Cortex decides every run (ADR 0044) and
// sends it as a job, so a runner runs no Sail engine of its own. What it keeps of the board's Sail is what holds the runs
// it is sent: this machine's limits, Pause Sail and whether the owner's approval gate is on.

/** `PUT`: what the board's Sail is, for the machine to run by. */
export const FLEET_SAIL_PATH = "/fleet/sail";

/**
 * `PUT /api/sail/fleet/:id/limits`: a machine's limits, partially. Only what is sent becomes its own.
 * `maxConcurrent: null` puts that number alone back on the board's, and `reset` every limit.
 */
export const UpdateSailLimitsInput = SailLimits.extend({
  quietHours: SailLimits.shape.quietHours.partial(),
})
  .partial()
  .extend({ maxConcurrent: SailLimits.shape.maxConcurrent.nullish(), reset: z.literal(true).optional() });
export type UpdateSailLimitsInput = z.infer<typeof UpdateSailLimitsInput>;

/**
 * `PUT /fleet/sail`: the limits the machine holds the runs it is sent to (the engine settings with this machine's
 * limits laid in, and on a server with several boards their totals), Pause Sail and the approval gate. `revision` names
 * what was sent, and the runner answers with it once it has taken it, so the board can tell what has arrived.
 */
export const MachineSailConfig = z.object({
  revision: z.string().min(1),
  paused: z.boolean(),
  engine: SailEngineSettings,
  /**
   * The machine's limits for every board together, on a server with several (ADR 0038); `engine` then has this board's
   * share. The runner holds its runs for all boards to these. Absent from a board that is the server's only one.
   */
  machineTotals: SailLimits.optional(),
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
  /**
   * Whether it takes the board's Sail settings (the `sail` capability, `PUT /fleet/sail`): every current runner does,
   * though none runs an engine of its own. False for one that needs an update; null until it answers.
   */
  runsSail: z.boolean().nullable(),
  limits: SailLimits,
  /** The ones set for it; the rest are the board's. */
  ownLimits: z.array(z.enum(SAIL_LIMIT_KEYS)),
  /** It has taken everything the board last changed of what it sends there: limits, Pause Sail, the approval gate. */
  synced: z.boolean(),
  /** Whether Pause Sail, as it stands on the board, has reached it; null until it has answered since the board started. */
  pauseDelivered: z.boolean().nullable(),
  /** Its runs going now and started today, as the board has seen them. */
  activeRuns: z.number().int(),
  runsToday: z.number().int(),
});
export type SailMachine = z.infer<typeof SailMachine>;
