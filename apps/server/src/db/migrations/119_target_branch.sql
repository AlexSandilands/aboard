-- The branch a task starts from and goes into, when it isn't its epic's or its project's (contracts delivery.ts taskTarget).
ALTER TABLE tasks ADD COLUMN target_branch TEXT;
-- An epic's integration branch that was there already: the board didn't make it, so it never makes it again.
ALTER TABLE tasks ADD COLUMN integration_branch_adopted INTEGER NOT NULL DEFAULT 0 CHECK (integration_branch_adopted IN (0, 1));
-- A project's default for its tasks; null for the repository's default branch.
ALTER TABLE projects ADD COLUMN target_branch TEXT;
