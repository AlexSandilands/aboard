-- Any machine (docs/features/fleet.md#any-machine, ADR 0039): a cloud board picks the machine a task runs on when it
-- goes, and the machine asks for the go-ahead before it first starts it. A task's, an epic's and a project's `run_on`
-- may now be 'any'; an epic's own `run_on` is new, and needs no column.

-- The machine picked for a task on Any machine. Not a choice of the user's: the task's setting still says Any machine.
CREATE TABLE machine_picks (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  -- The machine the task is with or on its way to; NULL once it lost the task before the go-ahead, or the hand-over
  -- failed, so the next start picks again.
  machine_id TEXT,
  machine_name TEXT NOT NULL,
  -- Why that one, in a sentence.
  reason TEXT NOT NULL,
  picked_at TEXT NOT NULL,
  -- When the machine was told it may start the task; NULL until then. Once set, the task is never picked again.
  go_ahead_at TEXT,
  -- The machines that lost it before the go-ahead, as a JSON list of ids: each is picked again only once it let go.
  dropped_json TEXT NOT NULL DEFAULT '[]'
);
