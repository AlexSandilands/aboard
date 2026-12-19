-- Machines that go quiet, and tasks reassigned from one to another (docs/features/fleet.md#disconnected-machines).

-- When the board last counted a machine as disconnected; NULL while it is in contact.
ALTER TABLE fleet ADD COLUMN disconnected_at TEXT;

-- The branch the held task's work was last seen on there, as origin has it: what a reassign forks from when the
-- machine can't be asked any more.
ALTER TABLE task_holds ADD COLUMN branch TEXT;

-- The task as the machine last had it, from the first edit made here that it hasn't answered; NULL while the board's
-- copy is that. What a machine that loses the task says later is compared with this, not with the user's own edits.
ALTER TABLE task_holds ADD COLUMN base_json TEXT;

-- The branch a reassigned task's work goes on (a WorkingBranch as JSON); NULL for a task that never was.
ALTER TABLE tasks ADD COLUMN working_branch_json TEXT;

-- Tasks a machine held and lost while it couldn't be told. Kept until it has given its copy up: what it still says of
-- the task is refused, and written in the task's Logbook.
CREATE TABLE lost_holds (
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  lost_at TEXT NOT NULL,
  -- The task as the machine last had it when it lost it, then as its last late update had it: what the next one is
  -- compared with.
  state_json TEXT NOT NULL,
  -- The branch its work was last seen on there, and whether the task has gone on on a fresh one since: until then
  -- another machine that takes it starts from a fork, since this one may still push there.
  branch TEXT,
  forked INTEGER NOT NULL DEFAULT 0,
  -- The machine's report of giving the task up, once it is written down.
  report_id TEXT,
  PRIMARY KEY (task_id, machine_id)
);
CREATE INDEX lost_holds_machine ON lost_holds (machine_id);
