-- The last machine that held the task (docs/features/remote-machines.md#where-a-task-ran): written at each hand-over
-- and kept once the task is back, so the card keeps the machine's letter as history ("Ran on engine"). The name and
-- prefix are copied, so the history reads the same after the machine is removed or the board restored elsewhere;
-- backups leave out only the id, which means nothing on another board. NULL for a task that never ran on a machine.
ALTER TABLE tasks ADD COLUMN ran_on_machine_id TEXT;
ALTER TABLE tasks ADD COLUMN ran_on_machine_name TEXT;
ALTER TABLE tasks ADD COLUMN ran_on_machine_prefix TEXT;
