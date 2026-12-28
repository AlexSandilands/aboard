-- Moving single tasks to another board of the same server (ADR 0059, docs/features/project-moves.md#moving-single-tasks).

-- The tasks of a move that took no project along, as a JSON list of ids; NULL for a whole project's. For such a move
-- `project_id` is the project the tasks came from, or the first of them, which stayed where it was.
ALTER TABLE project_moves ADD COLUMN task_ids_json TEXT;

-- Set for a task that moved without its project, which stayed here.
ALTER TABLE moved_tasks ADD COLUMN alone INTEGER NOT NULL DEFAULT 0 CHECK (alone IN (0, 1));
