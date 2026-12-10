-- A task's own model per operation Autopilot runs on it (docs/features/autopilot.md#models): a TaskOperationModels as
-- JSON, {taskRun?, prFix?, customTask?}; NULL follows the automation, then the board.
ALTER TABLE tasks ADD COLUMN operation_models_json TEXT;
