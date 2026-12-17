-- The digest of what changed is gone: its table, its switches at every scope, its runs, pauses and the tokens they
-- spent, the inbox items that told of one, and its board-wide model choice.
DROP TABLE IF EXISTS sail_digests;
DELETE FROM sail_settings WHERE automation = 'digest';
DELETE FROM sail_runs WHERE automation = 'digest';
DELETE FROM sail_auto_pauses WHERE automation = 'digest';
DELETE FROM session_usage WHERE source = 'run_output' AND purpose = 'digest';
DELETE FROM notifications WHERE dedupe_key LIKE 'digest:%';
UPDATE settings SET value_json = json_remove(value_json, '$.digest')
WHERE key = 'operationModels' AND json_valid(value_json) AND json_type(value_json) = 'object';
