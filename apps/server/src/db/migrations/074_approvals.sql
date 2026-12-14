-- The approval gate of a board in the cloud (docs/features/cortex.md#approval, ADR 0030). Both stay NULL on a board at
-- home, which has no credentials to tell callers apart by.

-- Which credential made the task (a TaskOrigin as JSON); NULL for a task from before this.
ALTER TABLE tasks ADD COLUMN origin_json TEXT;

-- The owner's yes that the task may be started: how, by which credential, when, and what was approved, so a later change
-- can be told from it. NULL for a task that has none.
ALTER TABLE tasks ADD COLUMN approval_json TEXT;

-- Tasks from before the gate count as approved. Their own date rather than today's, so a backup brought up to this
-- schema says the same. The server fills in what was approved when it starts.
UPDATE tasks SET approval_json = json_object(
  'how', 'before_gate', 'by', NULL, 'at', created_at, 'content', NULL, 'place', NULL, 'drifted', json('false')
);

-- `connector`: the assistant the owner talks to. A CHECK can't be changed in place, so the table is made again.
CREATE TABLE devices_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('browser', 'client', 'connector', 'runner')),
  name TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT
);
INSERT INTO devices_new SELECT id, kind, name, secret_hash, created_at, last_used_at, expires_at FROM devices;
DROP TABLE devices;
ALTER TABLE devices_new RENAME TO devices;
