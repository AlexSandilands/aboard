// Settings-table keys for Sail's engine, apart from the service so modules it imports can read them too.

/** Settings-table keys for the engine. Only the settings are exported in backups; pause stays with the machine. */
export const SAIL_ENGINE_KEY = "sailEngine";
export const SAIL_PAUSED_KEY = "sailPaused";

/** The dedupe key of a run a runner keeps for its board (`SailService.adopt`), before the run's id. */
export const ADOPTED_PREFIX = "machine:";
