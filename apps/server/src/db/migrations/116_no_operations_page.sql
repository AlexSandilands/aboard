-- The page that listed every kind of run's model is gone (docs/features/sail.md#models). The model for all the user's own
-- automations goes to each of them that picked none, and those of new sessions, Ask and project checklists, which have no
-- setting any more, are dropped.
INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
SELECT 'board', '', 'custom:' || c.id, 'inherit',
  json_object('modelChoice', json_extract(s.value_json, c.path)), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM settings s
JOIN (
  SELECT id,
    CASE json_extract(trigger_json, '$.kind') WHEN 'schedule' THEN '$.customDetached' ELSE '$.customTask' END AS path
  FROM sail_custom
  WHERE json_extract(action_json, '$.kind') = 'agent' AND COALESCE(json_extract(action_json, '$.model'), 'inherit') = 'inherit'
) c
WHERE s.key = 'operationModels' AND json_valid(s.value_json) AND json_type(s.value_json, c.path) = 'object'
ON CONFLICT (scope_kind, scope_id, automation) DO UPDATE
SET config_json = json_set(config_json, '$.modelChoice', json_extract(excluded.config_json, '$.modelChoice'))
WHERE COALESCE(json_extract(config_json, '$.modelChoice'), 'inherit') = 'inherit';
UPDATE settings
SET value_json = json_remove(value_json, '$.customTask', '$.customDetached', '$.launch', '$.ask', '$.projectChecklist')
WHERE key = 'operationModels' AND json_valid(value_json) AND json_type(value_json) = 'object';
