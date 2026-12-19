-- A project with no repository on a server in the cloud (docs/features/cortex.md#projects-by-machine-and-folder): the
-- machine its folder is on and the folder there are its key, as the repository is for the rest. The folder is kept
-- apart from workspace_root, which names a folder on the server's own computer and stays NULL in the cloud. The machine's
-- id is kept when the machine is removed, so the project says which machine it was; no foreign key for that reason.
-- General, and every project with a repository, has neither.
ALTER TABLE projects ADD COLUMN machine_id TEXT;
ALTER TABLE projects ADD COLUMN machine_folder TEXT;
-- normalizeWorkspaceKey of the folder: what two calls naming one folder agree on.
ALTER TABLE projects ADD COLUMN machine_folder_key TEXT;
CREATE UNIQUE INDEX projects_on_machine ON projects (machine_id, machine_folder_key) WHERE machine_id IS NOT NULL;
