-- Cortex's map of each project's folder on each machine (docs/features/fleet.md#projects-on-a-machine): what the machine
-- last reported (`checkouts` in its status), and the folder a set-up or a clone just made, so an offline machine's folder
-- still shows and placement knows which machines have the project without asking them. The runner's own record
-- (copied_projects) stays the truth on its disk; this follows it. Not in backups: the machines report it again.
CREATE TABLE project_folders (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  -- As the machine reported it (home written `~`), or as it was chosen until then.
  path TEXT NOT NULL,
  -- `host/owner/repo` the folder is a clone of; for a folder project, the git remote noticed in its folder.
  remote TEXT,
  -- 'ready' or 'missing'. A machine that reports no folder for the project has no row.
  state TEXT NOT NULL DEFAULT 'ready',
  -- When the machine last reported it; NULL for a folder chosen that it hasn't reported yet.
  seen_at TEXT,
  PRIMARY KEY (project_id, machine_id)
);
CREATE INDEX project_folders_machine ON project_folders (machine_id);

-- A project keyed by a folder on a machine (085) keeps that key on its row, as agents name it; the folder is also that
-- machine's row of the map. A key whose machine was removed has no row: the map is of the board's machines.
INSERT INTO project_folders (project_id, machine_id, path, remote, state, seen_at)
SELECT p.id, p.machine_id, p.machine_folder, p.machine_folder_remote, 'ready', NULL
FROM projects p
JOIN fleet f ON f.id = p.machine_id
WHERE p.machine_folder IS NOT NULL;
