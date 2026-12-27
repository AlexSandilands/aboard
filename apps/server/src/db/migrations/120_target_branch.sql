-- The branch a task starts from and goes into, when it isn't its epic's or its project's (contracts delivery.ts taskTarget).
ALTER TABLE tasks ADD COLUMN target_branch TEXT;
-- An epic's integration branch that was there already: the board didn't make it, so it never makes it again.
ALTER TABLE tasks ADD COLUMN integration_branch_adopted INTEGER NOT NULL DEFAULT 0 CHECK (integration_branch_adopted IN (0, 1));
-- A project's default for its tasks; null for the repository's default branch.
ALTER TABLE projects ADD COLUMN target_branch TEXT;
-- What a local review round's reviewer was told to compare the change with; null for the repository's default branch.
ALTER TABLE task_reviews ADD COLUMN target_branch TEXT;
-- The review named the round it was for, so it is known to be of a change compared with that branch.
ALTER TABLE task_reviews ADD COLUMN round_named INTEGER NOT NULL DEFAULT 0 CHECK (round_named IN (0, 1));
-- An epic branch is the board's only in the repository it made it in (services/tasks.ts setDelivery).
UPDATE logbook_entries SET payload_json = json_set(payload_json, '$.repository', (
  SELECT p.repository FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = logbook_entries.task_id
)) WHERE type = 'delivery_changed' AND json_extract(payload_json, '$.delivery') = 'integration';
