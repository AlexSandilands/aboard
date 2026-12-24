-- Budgets, Sail's daily caps and quiet hours, Preview everything, how long worktrees are kept and the owner's own model
-- prices are gone.

-- While Preview everything was on, Sail only noted what it would do. Every automation that is on, in any project or epic
-- too, goes to its own Preview, or they would all start for real with the update. A recurring rule has no Preview, so it
-- is switched off, for the owner to switch on again.
UPDATE sail_settings SET mode = 'preview', last_on_mode = 'preview'
WHERE mode = 'on'
  AND EXISTS (SELECT 1 FROM settings WHERE key = 'sailEngine' AND json_extract(value_json, '$.dryRun') = 1);
UPDATE sail_recurring SET enabled = 0
WHERE enabled = 1
  AND EXISTS (SELECT 1 FROM settings WHERE key = 'sailEngine' AND json_extract(value_json, '$.dryRun') = 1);

UPDATE settings SET value_json = json_remove(value_json, '$.dailyRunCap', '$.dailySpendCapUsd', '$.quietHours',
  '$.dryRun', '$.worktreeRetentionDays', '$.agentDefaults.budgetUsd')
WHERE key = 'sailEngine';
UPDATE settings SET value_json = json_remove(value_json, '$.muteInQuietHours') WHERE key = 'notifications';
DELETE FROM settings
WHERE key IN ('headlessReviewBudgetUsd', 'issueImportBudgetUsd', 'modelPriceOverrides', 'modelPriceFetch');

UPDATE sail_settings SET config_json = json_remove(config_json, '$.budgetUsd')
WHERE json_type(config_json, '$.budgetUsd') IS NOT NULL;

-- A machine's own limits are how many agents may run at once, and no more.
UPDATE fleet SET sail_limits_json = CASE
  WHEN json_type(sail_limits_json, '$.maxConcurrent') IS NULL THEN NULL
  ELSE json_object('maxConcurrent', json_extract(sail_limits_json, '$.maxConcurrent')) END
WHERE sail_limits_json IS NOT NULL;
