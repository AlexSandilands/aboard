import type { z } from "zod";
import { SailEngineSettings } from "./sail.ts";

// A machine's Sail limits (docs/features/fleet.md#sail-on-the-machine), apart from the rest of the fleet contract,
// which uses them, so neither imports the other.

/** The engine settings that are each machine's own: how much runs there. */
export const SailLimits = SailEngineSettings.pick({
  maxConcurrent: true,
});
export type SailLimits = z.infer<typeof SailLimits>;

/** The limits in a full set of engine settings. */
export const limitsOf = (engine: SailLimits): SailLimits => ({
  maxConcurrent: engine.maxConcurrent,
});

/**
 * What a board sets of a machine's limits for itself, on a server with several boards (ADR 0038). The number is a
 * ceiling under the machine's own, so a board can only ask for less.
 */
export const SailLimitsOverride = SailLimits.partial();
export type SailLimitsOverride = z.infer<typeof SailLimitsOverride>;

/** The limits a board's runs on the machine go by: the machine's, under the board's own where it set them. */
export const boardLimitsOn = (total: SailLimits, own: SailLimitsOverride | null): SailLimits =>
  own ? { maxConcurrent: Math.min(total.maxConcurrent, own.maxConcurrent ?? total.maxConcurrent) } : total;
