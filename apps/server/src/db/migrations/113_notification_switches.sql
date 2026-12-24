-- Notifications have a switch per group instead of one per kind. A group is on if any of its kinds was, a kind nobody had
-- set counting as its default then (on, but for the two in news); only what differs from the group's default is stored.
UPDATE settings SET value_json = json_object('switches', json(json_patch(json_patch(json_patch(json_patch(
    CASE WHEN MAX(
        COALESCE(json_extract(value_json, '$.kinds.thread_waiting'), 1),
        COALESCE(json_extract(value_json, '$.kinds.session_waiting'), 1),
        COALESCE(json_extract(value_json, '$.kinds.thread_waited'), 1),
        COALESCE(json_extract(value_json, '$.kinds.agent_request'), 1),
        COALESCE(json_extract(value_json, '$.kinds.review_finished'), 1),
        COALESCE(json_extract(value_json, '$.kinds.suggestion'), 1),
        COALESCE(json_extract(value_json, '$.kinds.automation_draft'), 1)
      ) = 0
      THEN '{"needs_you":false}' ELSE '{}' END,
    CASE WHEN MAX(
        COALESCE(json_extract(value_json, '$.kinds.pr_checks_failing'), 1),
        COALESCE(json_extract(value_json, '$.kinds.pr_changes_requested'), 1),
        COALESCE(json_extract(value_json, '$.kinds.pr_ready'), 1)
      ) = 0
      THEN '{"pull_requests":false}' ELSE '{}' END),
    CASE WHEN json_extract(value_json, '$.kinds.sail_failed') = 0
      THEN '{"sail_trouble":false}' ELSE '{}' END),
    CASE WHEN json_extract(value_json, '$.kinds.task_quiet') = 0
      THEN '{"quiet":false}' ELSE '{}' END),
    CASE WHEN json_extract(value_json, '$.kinds.task_unblocked') = 1 OR json_extract(value_json, '$.kinds.sail_notice') = 1
      THEN '{"news":true}' ELSE '{}' END)
  ))
WHERE key = 'notifications';
