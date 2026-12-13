-- Who may use a board in the cloud (docs/features/cortex.md#sign-in-and-devices, ADR 0026): one row per credential the
-- server issued. Not part of a backup: a board restored elsewhere has its owner sign in and add devices again. `id` is
-- the public half of the credential (`<id>.<secret>`), which finds the row; `secret_hash` is the SHA-256 of the rest. A
-- revoked credential's row is deleted.
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('browser', 'client', 'runner')),
  name TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT
);
