-- A cloud server's work without a task, which runs on machines (docs/features/cortex.md#work-without-a-task, ADR 0032).

-- The machine picked for an automation in one project, over the project's Runs on. Orchestrate's only: a custom
-- automation's pick is on the automation (sail_custom.machine_id).
CREATE TABLE sail_machines (
  automation TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  PRIMARY KEY (automation, project_id)
);

-- Which machine may be acting on an automation's work in a project. Written before the machine is told it has the work,
-- and deleted once it has said it hasn't, so no other is given it meanwhile. Goes with the machine.
CREATE TABLE sail_work (
  automation TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  PRIMARY KEY (automation, project_id)
);

-- A run of this server's own sent to a machine as a job, for work without a held task. `machine_id` is for runs a
-- machine's own Sail made.
ALTER TABLE sail_runs ADD COLUMN sent_to_id TEXT;
ALTER TABLE sail_runs ADD COLUMN sent_to_name TEXT;

-- The machine's time zone, by which its schedules and quiet hours go. NULL until it has said.
ALTER TABLE fleet ADD COLUMN time_zone TEXT;
-- When another install took this machine's place: the runs before it are the old install's, which the new one hasn't got.
ALTER TABLE fleet ADD COLUMN replaced_at TEXT;

-- On a cloud server: what waits for the owner's yes (AutomationProposal), and the last yes they gave (AutomationApproval).
ALTER TABLE sail_custom ADD COLUMN proposal_json TEXT;
ALTER TABLE sail_custom ADD COLUMN approval_json TEXT;

-- When a scope last went off or back to inheriting, for where a yes switches an automation back on: updated_at moves with
-- every edit. NULL while it is on, and on rows from before this.
ALTER TABLE sail_settings ADD COLUMN last_on_at TEXT;

-- On a cloud server: the machine that last said what it did on another person's PR. NULL where this server did it.
ALTER TABLE repo_pr_reviews ADD COLUMN machine_id TEXT;
