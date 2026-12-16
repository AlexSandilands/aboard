-- On a cloud server, the machine a run of a task's work went to (ADR 0042): its agent ran there, so the run counts
-- toward that machine's daily caps, not the server's own. Set as the run is recorded or sent, and kept when the task
-- later leaves the machine. `sent_to_id` is for work without a held task, and decides where the run goes.
ALTER TABLE sail_runs ADD COLUMN ran_on_id TEXT;
