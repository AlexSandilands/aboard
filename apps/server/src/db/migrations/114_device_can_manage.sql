-- "Can manage Cortex" on a device (ADR 0051), as in the server's own database (db/serverDatabase.ts), of which the first
-- board keeps a copy. On by default here: a row an older version adds is of a time when every browser could.
ALTER TABLE devices ADD COLUMN can_manage INTEGER NOT NULL DEFAULT 1;
ALTER TABLE devices ADD COLUMN asked_at TEXT;
ALTER TABLE devices ADD COLUMN app_of TEXT;
ALTER TABLE devices ADD COLUMN session_mark TEXT;
