-- The dispatch fence's numbers (docs/features/fleet.md#the-dispatch-fence): what was sent to a machine for a task is
-- refused there once Cortex has taken the task from it or stopped it since, by a count, never by the clocks.

-- On Cortex, per task, a count that every hold placed or ended and every stop moves on. No foreign key: it outlives the
-- task (deleted, or put back from a backup), so a number is never given out twice.
CREATE TABLE task_fences (
  task_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  -- The count at the task's last stop: what was sent before it, held or not, goes nowhere.
  stopped_seq INTEGER NOT NULL DEFAULT 0
);

-- The count at the loss, which the give-up carries and its answer names; and, for a loss a restore made, the task's
-- links as they were before it (the backup's copy may lack a session that still runs there).
ALTER TABLE lost_holds ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lost_holds ADD COLUMN links_json TEXT;

-- Tasks a machine held or was still to give up that a whole-board restore took off the board: it is still told to stop
-- them, by id, with the links they had. No key to tasks: there is no task.
CREATE TABLE gone_holds (
  task_id TEXT NOT NULL,
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  links_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (task_id, machine_id)
);
CREATE INDEX gone_holds_machine ON gone_holds (machine_id);

-- On a machine, the task's count a run Cortex sent here went with (`sail.adopt`): a late give-up of an earlier loss
-- leaves the run's worktree and branch alone once its job is forgotten. Null for every other run.
ALTER TABLE sail_runs ADD COLUMN fence INTEGER;

-- On a machine, per task, the highest count Cortex took it or stopped it at: nothing sent with a lower one starts.
CREATE TABLE revoked_fences (
  task_id TEXT PRIMARY KEY,
  below INTEGER NOT NULL
);
