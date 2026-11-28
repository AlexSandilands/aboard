-- What the board's user asked of a task a machine holds that only the board can do once the task is back: archive it,
-- delete it, move it to another project, make it an epic (docs/features/remote-machines.md#archiving-deleting-and-moving-a-held-task).
-- The board takes the task back when nothing works on it there and then carries them out, in order. Not part of a
-- backup, like task_holds: they are about this board and its machines.
--
-- `task_id` is the held task the action waits for; `target_id` the task it is done to: the same task, or its epic when
-- the epic's archive, delete or move takes the held task along. Rows recorded together share `group_id`, and the
-- action is carried out once the last of them is back; cancelling one cancels the group.
CREATE TABLE held_intents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,
  requested_at TEXT NOT NULL
);
CREATE INDEX held_intents_task ON held_intents (task_id);
CREATE INDEX held_intents_target ON held_intents (target_id);
