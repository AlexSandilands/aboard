-- Moving a project to another board of the same server (ADR 0040, docs/features/project-moves.md).

-- This board's side of each move of a project, written in the transaction that brought the project in or took it out.
-- A start after a crash reads these, not the server's journal, to tell how far a move got.
CREATE TABLE project_moves (
  id TEXT PRIMARY KEY,
  side TEXT NOT NULL CHECK (side IN ('in', 'out')),
  -- The project as it was on the board it came from, and the one its tasks are in here when they were put into another.
  project_id TEXT NOT NULL,
  into_project_id TEXT,
  project_title TEXT NOT NULL,
  other_board_id TEXT NOT NULL,
  other_board_name TEXT NOT NULL,
  tasks INTEGER NOT NULL,
  at TEXT NOT NULL
);

-- What is left of a task that moved away with its project: where it is now. Its number isn't given to another task.
CREATE TABLE moved_tasks (
  task_id TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  number_prefix TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  move_id TEXT NOT NULL,
  to_board_id TEXT NOT NULL,
  to_board_name TEXT NOT NULL,
  to_number INTEGER NOT NULL,
  to_number_prefix TEXT NOT NULL DEFAULT '',
  moved_at TEXT NOT NULL,
  UNIQUE (number_prefix, number)
);

-- A task that came with its project and was given a new number here: its number on the board it came from (MovedFrom).
ALTER TABLE tasks ADD COLUMN moved_from_json TEXT;
