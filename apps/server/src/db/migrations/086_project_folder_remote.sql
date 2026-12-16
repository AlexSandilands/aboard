-- A project keyed by a folder on a machine (085) whose folder has gained a git remote since: the remote's address, as a
-- call that machine passed on named it, so the owner is offered to key the project by it
-- (docs/features/cortex.md#projects-by-machine-and-folder). NULL for every other project, and once it is keyed so.
ALTER TABLE projects ADD COLUMN machine_folder_remote TEXT;
