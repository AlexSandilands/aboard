-- Whether a task's agent shows the user a mockup and waits for their pick before it builds (contracts checkWithUser.ts).
-- Never on together with auto_merge.
ALTER TABLE tasks ADD COLUMN mockup_first INTEGER NOT NULL DEFAULT 0 CHECK (mockup_first IN (0, 1));
