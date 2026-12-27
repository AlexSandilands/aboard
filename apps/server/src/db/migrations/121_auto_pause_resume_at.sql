-- When a pause made only by passing errors lifts itself (docs/features/sail.md#health-and-hints); null waits for the user.
ALTER TABLE sail_auto_pauses ADD COLUMN resume_at TEXT;
