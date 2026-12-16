-- Machines keep no copy of the tasks they run (ADR 0042): the board's edits waiting for one, what waited for a held
-- task to come back, the replaced installs' tasks and a runner's copies go. Holds and lost holds stay.
DROP TABLE IF EXISTS held_edits;
DROP TABLE IF EXISTS held_intents;
DROP TABLE IF EXISTS replaced_holds;
DROP TABLE IF EXISTS working_copies;
DROP TABLE IF EXISTS applied_edits;

-- What a reassign forked from when the old machine kept a copy, and that copy as it last had the task: nothing is forked
-- or compared now.
ALTER TABLE task_holds DROP COLUMN branch;
ALTER TABLE task_holds DROP COLUMN base_json;
ALTER TABLE lost_holds DROP COLUMN state_json;
ALTER TABLE lost_holds DROP COLUMN branch;
ALTER TABLE lost_holds DROP COLUMN forked;
