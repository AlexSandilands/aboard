// Settings-table keys for Sail's engine, apart from the service so modules it imports can read them too.

/** Settings-table keys for the engine. Only the settings are exported in backups; pause stays with the machine. */
export const SAIL_ENGINE_KEY = "sailEngine";
export const SAIL_PAUSED_KEY = "sailPaused";
/** The automations the user let machines suggest improvements to (Improve automations), by key. */
export const SAIL_IMPROVE_KEY = "sailImprove";
/** The tuning hints the user dismissed, by id, newest last. Like pause, not in backups. */
export const SAIL_DISMISSED_HINTS_KEY = "sailDismissedHints";
/**
 * The custom automations last on by the switches of some projects or epics, not everywhere: by key, the mode they were in
 * (services/automationRequests.ts). In backups, with the switches it says this of.
 */
export const SAIL_LAST_ON_APART_KEY = "sailLastOnApart";
/** On a runner with a store for each of several boards: the machine's limits for all of them, as the board sent them. */
export const SAIL_MACHINE_TOTALS_KEY = "sailMachineTotals";

/** The dedupe key of a run a runner keeps for its board (`SailService.adopt`), before the run's id. */
export const ADOPTED_PREFIX = "machine:";
/** After an adopted run's id in its key: the task Cortex sent it for, which the machine has no row of. */
export const ADOPTED_TASK_MARK = "/task:";
