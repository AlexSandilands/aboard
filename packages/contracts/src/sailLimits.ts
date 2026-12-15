import type { z } from "zod";
import { SailEngineSettings } from "./sail.ts";

// A machine's Sail limits (docs/features/fleet.md#sail-on-the-machine), apart from the rest of the fleet contract,
// which uses them, so neither imports the other.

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
 * What a board sets of a machine's limits for itself, on a server with several boards (ADR 0037). Each number is a
 * ceiling under the machine's own, so a board can only ask for less; quiet hours, when set, are the board's instead.
 */
export const SailLimitsOverride = SailLimits.partial();
export type SailLimitsOverride = z.infer<typeof SailLimitsOverride>;

const lowerCap = (total: number | null, own: number | null | undefined): number | null =>
  own === undefined || own === null ? total : total === null ? own : Math.min(total, own);

/** The limits a board's runs on the machine go by: the machine's, under the board's own where it set them. */
export const boardLimitsOn = (total: SailLimits, own: SailLimitsOverride | null): SailLimits =>
  own
    ? {
        maxConcurrent: Math.min(total.maxConcurrent, own.maxConcurrent ?? total.maxConcurrent),
        dailyRunCap: lowerCap(total.dailyRunCap, own.dailyRunCap),
        dailySpendCapUsd: lowerCap(total.dailySpendCapUsd, own.dailySpendCapUsd),
        quietHours: own.quietHours ?? total.quietHours,
      }
    : total;
