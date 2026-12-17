-- No session request is passed to a machine any more: machines keep no copy of a task, and Cortex's Sail runs every
-- request itself (ADR 0042). One that was passed on was never run here, so it goes.
DELETE FROM task_session_requests WHERE passed_to IS NOT NULL;
ALTER TABLE task_session_requests DROP COLUMN passed_to;
