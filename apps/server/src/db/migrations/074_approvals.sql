-- The approval gate of a board in the cloud (docs/features/cortex.md#approval, ADR 0030). A board at home has no gate, for
-- want of credentials to tell callers apart by: it writes neither column, and nothing there reads what this puts in them.

-- Which credential made the task (a TaskOrigin as JSON); NULL for a task from before this.
ALTER TABLE tasks ADD COLUMN origin_json TEXT;

-- The owner's yes that the task may be started: how, by which credential, when, and what was approved, so a later change
-- can be told from it. NULL for a task that has none.
ALTER TABLE tasks ADD COLUMN approval_json TEXT;

-- Tasks from before the gate count as approved. Their own date rather than today's, so a backup brought up to this
-- schema says the same. The server fills in what was approved when it starts. One past Planned that a machine has, or
-- had, was started there.
UPDATE tasks SET approval_json = json_object(
  'how', 'before_gate', 'by', NULL, 'at', created_at, 'content', NULL, 'place', NULL, 'drifted', json('false'),
  'begun', json(CASE WHEN status NOT IN ('backlog', 'planned') AND (
    ran_on_machine_name IS NOT NULL
    OR EXISTS (SELECT 1 FROM working_copies WHERE task_id = tasks.id AND role = 'held')
  ) THEN 'true' ELSE 'false' END)
);

-- Whose credential asked for what waits for a held task (a Requester as JSON), so a move the owner asked for keeps the
-- approval and an agent's doesn't. NULL for one from before this.
ALTER TABLE held_intents ADD COLUMN requester_json TEXT;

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
