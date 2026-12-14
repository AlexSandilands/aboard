-- Joining with a short code, and a new install in an old machine's place (docs/features/fleet.md#joining-with-a-code,
-- ADR 0031).

-- The install a machine's credential was made for, by its instance id: no other can connect with it. NULL for one
-- made by hand, which belongs to the first machine that connects with it.
ALTER TABLE devices ADD COLUMN instance_id TEXT;

-- Tasks the old install of a replaced machine had worked on, until they go on somewhere: whoever takes one starts from a
-- fork of what was last pushed, since the old install may still be there with an agent on the branch.
CREATE TABLE replaced_holds (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  -- The machine whose install was replaced: the replacement has its place, so this is where the task goes.
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  replaced_at TEXT NOT NULL,
  -- The branch its work was last seen on there; NULL when none was.
  branch TEXT,
  -- 1 for one the old install still held: it goes to the replacement by itself, once its project is set up there.
  -- 0 for one that had been taken back from it before, which stays where it is.
  hand_over INTEGER NOT NULL
);
CREATE INDEX replaced_holds_machine ON replaced_holds (machine_id);
