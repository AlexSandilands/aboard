/** Takes the server's database back to before the last migrations that changed a table: there were no commands. */
const BEFORE_COMMANDS = "DROP TABLE command_runs;";

/** Back to when only whole projects moved too, the one before it. */
const BEFORE_TASK_MOVES = [BEFORE_COMMANDS, "ALTER TABLE project_moves DROP COLUMN task_ids_json;"].join("\n");

/** Back to when machines had no colours too, the one before it. */
export const BEFORE_MACHINE_COLORS = [BEFORE_TASK_MOVES, "ALTER TABLE machines DROP COLUMN color;"].join("\n");

/** Back to when no agent could pass on a yes too, the one before it. */
const BEFORE_PASSES_ON_YES = [BEFORE_MACHINE_COLORS, "ALTER TABLE devices DROP COLUMN passes_on_yes;"].join("\n");

/** Back to when a switch had when it went off too, the one before it. */
export const BEFORE_NO_LAST_PLACES = [
  BEFORE_PASSES_ON_YES,
  "ALTER TABLE sail_settings ADD COLUMN last_on_at TEXT;",
].join("\n");

/** Back to before a device could manage Cortex or not too, the one before it. */
export const BEFORE_CAN_MANAGE = [
  BEFORE_NO_LAST_PLACES,
  ...["can_manage", "asked_at", "app_of", "session_mark"].map((column) => `ALTER TABLE devices DROP COLUMN ${column};`),
].join("\n");
