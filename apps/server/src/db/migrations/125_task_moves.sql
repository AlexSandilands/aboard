-- Moving single tasks to another board of the same server (ADR 0059, docs/features/project-moves.md#moving-single-tasks).

-- The tasks of a move that took no project along, as a JSON list of ids; NULL for a whole project's. For such a move
-- `project_id` is the project the tasks came from, or the first of them, which stayed where it was.
ALTER TABLE project_moves ADD COLUMN task_ids_json TEXT;

-- Set for a task that moved without its project, which stayed here.
ALTER TABLE moved_tasks ADD COLUMN alone INTEGER NOT NULL DEFAULT 0 CHECK (alone IN (0, 1));

-- The number a machine had given the task before a migration into Cortex (`moved_from_json` with `sameBoard`), as it was
-- here: `#E7` in a note or commit of this board still finds it, and it is the task's again when it comes back.
ALTER TABLE moved_tasks ADD COLUMN alias_json TEXT;
