-- The machine an import was last sent to, by id beside its name (095): after a restart the import goes back to it, so
-- a job still running there is joined rather than a second agent started elsewhere
-- (docs/features/issue-import.md#on-a-machine).
ALTER TABLE task_imports ADD COLUMN machine_id TEXT;
