-- A board's run given up on because the machine doing its job couldn't be reached
-- (docs/features/remote-machines.md#a-machine-that-couldnt-be-reached): the machine's id, so that once the machine is
-- reached again how the job really ended is read there and the run corrected. Kept on the run, not found through the
-- task's hold, which a hand-back can end meanwhile. NULL for every other run, and once the run has been corrected.
ALTER TABLE autopilot_runs ADD COLUMN unreachable_machine_id TEXT;
-- Looked up on every check of a connected machine: only the few marked runs are in it.
CREATE INDEX autopilot_runs_unreachable ON autopilot_runs (unreachable_machine_id)
  WHERE unreachable_machine_id IS NOT NULL;

-- The run whose failure paused the automation in the project, so that correcting that run lifts this pause and no
-- other. NULL for a pause from before this, or once resumed.
ALTER TABLE autopilot_auto_pauses ADD COLUMN run_id TEXT;
