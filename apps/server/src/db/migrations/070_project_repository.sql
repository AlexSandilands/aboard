-- The address of a project's repository (`github.com/owner/repo`), beside its folder (ADR 0025): what names the project
-- on a server with no folders, docs/features/cortex.md#projects-by-repository. NULL until it is given or read from the
-- folder's git remote. Not unique: on a board two folders may share a repository.
ALTER TABLE projects ADD COLUMN repository TEXT;
