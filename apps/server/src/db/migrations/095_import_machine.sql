-- An import runs on one of the user's machines (docs/features/issue-import.md#on-a-machine): the machine it was sent
-- to, and why it waits while none can take it, so the task can say so.
ALTER TABLE task_imports ADD COLUMN machine_name TEXT;
ALTER TABLE task_imports ADD COLUMN waiting TEXT;
