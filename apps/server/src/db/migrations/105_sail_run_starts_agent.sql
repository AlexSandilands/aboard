-- Whether a run's automation started an agent when the run was recorded (1) or not (0): Start planned's one-agent rule
-- counts a running run by it, since the automation may since have been changed. NULL for runs from before, which the
-- rule counts unless their automation is a built-in one that starts none.
ALTER TABLE sail_runs ADD COLUMN starts_agent INTEGER;
