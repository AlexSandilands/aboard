-- What Sail's overview asks, which every open window reads again after most live events: each automation's latest finished
-- runs, the runs started today, and the week's dry runs. Without these each of them reads every run there ever was.
CREATE INDEX sail_runs_finished ON sail_runs (automation, finished_at) WHERE dry_run = 0 AND finished_at IS NOT NULL;
CREATE INDEX sail_runs_started ON sail_runs (started_at) WHERE dry_run = 0;
CREATE INDEX sail_runs_dry ON sail_runs (created_at, automation) WHERE dry_run = 1;
