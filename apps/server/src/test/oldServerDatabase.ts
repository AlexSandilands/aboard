/** Takes the server's database back to before the last migration that changed a table: a switch had when it went off. */
export const BEFORE_NO_LAST_PLACES = "ALTER TABLE sail_settings ADD COLUMN last_on_at TEXT;";

/** Back to before a device could manage Cortex or not too, the one before it. */
export const BEFORE_CAN_MANAGE = [
  BEFORE_NO_LAST_PLACES,
  ...["can_manage", "asked_at", "app_of", "session_mark"].map((column) => `ALTER TABLE devices DROP COLUMN ${column};`),
].join("\n");
