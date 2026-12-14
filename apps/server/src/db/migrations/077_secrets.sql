-- Credentials the server holds itself, such as the key its backup signs in to GitHub with (services/secrets.ts,
-- docs/features/cortex.md#secrets). `sealed` is encrypted with a key that isn't in the database. Not part of a backup.
CREATE TABLE secrets (
  name TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  created_at TEXT NOT NULL
);
