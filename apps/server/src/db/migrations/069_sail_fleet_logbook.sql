-- Autopilot is now Sail, the Machines feature is Fleet and the activity log is the Logbook (ADR 0024). This renames
-- the tables and columns; 069_sail_fleet_logbook_values (codeMigrations.ts) renames what is stored in them.
-- SQLite rewrites the foreign keys, indexes and triggers that name a renamed table, but not their own names.

DROP TRIGGER autopilot_custom_deleted;
DROP TRIGGER autopilot_settings_epic_deleted;
DROP TRIGGER autopilot_settings_project_deleted;
DROP INDEX autopilot_custom_name;
DROP INDEX autopilot_digests_created;
DROP INDEX autopilot_drafts_expires;
DROP INDEX autopilot_recurring_project;
DROP INDEX autopilot_runs_automation;
DROP INDEX autopilot_runs_created;
DROP INDEX autopilot_runs_project;
DROP INDEX autopilot_runs_session;
DROP INDEX autopilot_runs_status;
DROP INDEX autopilot_runs_task;
DROP INDEX autopilot_runs_unreachable;
DROP INDEX task_events_task;

ALTER TABLE autopilot_auto_pauses RENAME TO sail_auto_pauses;
ALTER TABLE autopilot_custom RENAME TO sail_custom;
ALTER TABLE autopilot_digests RENAME TO sail_digests;
ALTER TABLE autopilot_drafts RENAME TO sail_drafts;
ALTER TABLE autopilot_recurring RENAME TO sail_recurring;
ALTER TABLE autopilot_runs RENAME TO sail_runs;
ALTER TABLE autopilot_settings RENAME TO sail_settings;

ALTER TABLE machines RENAME TO fleet;
ALTER TABLE machine_tokens RENAME TO fleet_tokens;
ALTER TABLE machine_pairing_codes RENAME TO fleet_pairing_codes;
ALTER TABLE machine_sync RENAME TO fleet_sync;

ALTER TABLE task_events RENAME TO logbook_entries;

ALTER TABLE tasks RENAME COLUMN autopilot TO sail;
ALTER TABLE fleet RENAME COLUMN autopilot_limits_json TO sail_limits_json;
ALTER TABLE sail_recurring RENAME COLUMN flag_autopilot TO flag_sail;

CREATE UNIQUE INDEX sail_custom_name ON sail_custom (name COLLATE NOCASE);
CREATE INDEX sail_digests_created ON sail_digests (created_at);
CREATE INDEX sail_drafts_expires ON sail_drafts (expires_at);
CREATE INDEX sail_recurring_project ON sail_recurring (project_id);
CREATE INDEX sail_runs_automation ON sail_runs (automation, created_at DESC, id DESC);
CREATE INDEX sail_runs_created ON sail_runs (created_at);
CREATE INDEX sail_runs_project ON sail_runs (project_id, created_at) WHERE project_id IS NOT NULL;
CREATE INDEX sail_runs_session ON sail_runs (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX sail_runs_status ON sail_runs (status);
CREATE INDEX sail_runs_task ON sail_runs (task_id, created_at) WHERE task_id IS NOT NULL;
CREATE INDEX sail_runs_unreachable ON sail_runs (unreachable_machine_id) WHERE unreachable_machine_id IS NOT NULL;
CREATE INDEX logbook_entries_task ON logbook_entries (task_id, id);

CREATE TRIGGER sail_custom_deleted AFTER DELETE ON sail_custom BEGIN
  DELETE FROM sail_settings WHERE automation = 'custom:' || OLD.id;
END;
CREATE TRIGGER sail_settings_epic_deleted AFTER DELETE ON tasks BEGIN
  DELETE FROM sail_settings WHERE scope_kind = 'epic' AND scope_id = OLD.id;
END;
CREATE TRIGGER sail_settings_project_deleted AFTER DELETE ON projects BEGIN
  DELETE FROM sail_settings WHERE scope_kind = 'project' AND scope_id = OLD.id;
END;
