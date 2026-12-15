-- An epic's run_on is its choice of machine for its tasks (ADR 0039), on a cloud board only. Before it, nothing read an
-- epic's run_on, and a task pinned to a machine and then made an epic kept its own: that would now steer its tasks.
-- So no epic starts out with a choice; the owner makes one.
UPDATE tasks SET run_on = NULL WHERE kind = 'epic' AND run_on IS NOT NULL;
