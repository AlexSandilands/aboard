-- What each machine said was made in its checkout of a project (docs/features/stats.md#commits): the commits a local
-- branch's reflog there says were committed or picked there, read by `activity.read`. One row per commit, whichever
-- machine said it first; Stats counts each patch once per project. The machine id isn't a reference: a machine removed
-- since still made what it made. Not in backups: the machines' reflogs say it again.
CREATE TABLE machine_commits (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  patch_id TEXT NOT NULL,
  -- ISO, with the author's offset as git gave it.
  authored_at TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  task_id TEXT,
  branch TEXT NOT NULL,
  subject TEXT NOT NULL,
  PRIMARY KEY (project_id, hash)
);
CREATE INDEX machine_commits_patch ON machine_commits (project_id, patch_id);

-- Where the last read of each machine's activity in each project stopped, by the machine's clock (`readTo`), and when
-- this board stored it.
CREATE TABLE activity_watermarks (
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  read_to TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, project_id)
);
