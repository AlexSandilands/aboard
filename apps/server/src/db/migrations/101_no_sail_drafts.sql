-- Automations an agent writes are proposals on the automation now (draft_automation goes through
-- automationRequests.propose), so nothing writes a draft and nothing reads one: they go.
DROP TABLE IF EXISTS sail_drafts;
