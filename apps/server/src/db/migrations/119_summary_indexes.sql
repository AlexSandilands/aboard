-- What every task's summary asks: its last note, and its last clean PR review. Without these the first reads every
-- Logbook entry of the task and the second every one of its runs, whose output is long.
CREATE INDEX logbook_entries_type ON logbook_entries (task_id, type, id);
CREATE INDEX sail_runs_task_automation ON sail_runs (task_id, automation, status) WHERE task_id IS NOT NULL;
