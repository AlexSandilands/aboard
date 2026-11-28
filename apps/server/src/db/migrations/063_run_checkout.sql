-- The folder a run worked from on the machine it ran on: the project's workspace root when it started, which on a
-- runner is the checkout the user chose there (ADR 0019). Kept on the run so it still says where it ran once the
-- project moves. NULL for a run with no project folder, and for runs from before this.
ALTER TABLE autopilot_runs ADD COLUMN checkout_path TEXT;
