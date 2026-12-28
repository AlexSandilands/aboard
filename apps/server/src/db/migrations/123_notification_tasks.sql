-- The tasks a notification about several of them lists, as JSON (id, label and title as they were then): a yes to many
-- passed on by an agent (ADR 0056), whose text has no room for all of them. Null for every other one.
ALTER TABLE notifications ADD COLUMN tasks TEXT;
