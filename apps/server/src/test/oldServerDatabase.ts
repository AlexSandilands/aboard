/** Takes the server's database back to before a device could manage Cortex or not, the last migration of it to undo. */
export const BEFORE_CAN_MANAGE = ["can_manage", "asked_at", "app_of", "session_mark"]
  .map((column) => `ALTER TABLE devices DROP COLUMN ${column};`)
  .join("\n");
