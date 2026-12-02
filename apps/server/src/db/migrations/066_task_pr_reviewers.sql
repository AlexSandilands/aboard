-- Review PRs' reviewers per task (docs/features/autopilot.md#review-prs): a TaskPrReviewers as JSON, {count} or
-- {models}; NULL follows the automation's own reviewers.
ALTER TABLE tasks ADD COLUMN pr_reviewers_json TEXT;
