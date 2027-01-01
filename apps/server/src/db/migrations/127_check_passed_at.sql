-- When an automation's check script last ended cleanly in the project after failing (docs/features/sail.md#health-and-hints):
-- its failed checks before this don't count towards a pause. Its agents' failures still do.
ALTER TABLE sail_auto_pauses ADD COLUMN check_passed_at TEXT;
