-- A request Orchestrate made on the board for a task a machine holds, whose own Autopilot looks after it, is passed to
-- that machine as a held edit (docs/features/autopilot.md#task-sessions); its Task sessions runs it under the same id.
-- The board keeps its row, closed, for the one-session-per-hour rule, and never runs it. No foreign key: a machine
-- removed since must not reopen the row for the board to run.
ALTER TABLE task_session_requests ADD COLUMN passed_to TEXT;
