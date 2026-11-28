-- What a project needs on a machine, as checks the board runs there (docs/features/remote-machines.md#a-projects-checklist,
-- ADR 0021): a JSON ProjectChecklist, its checks as drafts until the user accepts each. NULL until an agent proposed
-- checks or the user added one.
ALTER TABLE projects ADD COLUMN checklist_json TEXT;
