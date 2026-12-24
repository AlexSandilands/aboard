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

/** The limits set for one machine: only these are its own, and the rest follow Agent controls. */
export const OwnSailLimits = SailLimits.partial();
export type OwnSailLimits = z.infer<typeof OwnSailLimits>;

export const SAIL_LIMIT_KEYS = ["maxConcurrent", "dailyRunCap", "dailySpendCapUsd", "quietHours"] as const;

/** The limits in a full set of engine settings. */
export const limitsOf = (engine: SailLimits): SailLimits => ({
  maxConcurrent: engine.maxConcurrent,
  dailyRunCap: engine.dailyRunCap,
  dailySpendCapUsd: engine.dailySpendCapUsd,
  quietHours: engine.quietHours,
});
