-- What an assistant app connected by signing in holds (docs/features/cortex.md#connecting-an-app, ADR 0035). The server's
-- own database has the same tables (db/serverDatabase.ts); a board's are used only where there is no server's, as with
-- devices. Not part of a backup. Every code, key and token is stored as its SHA-256 only.

-- Apps that registered themselves. One that comes with a metadata document isn't kept: its address is its id.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- When the owner last allowed it; null until then, and one never allowed is dropped after a day.
  used_at TEXT
) STRICT;

-- A code the owner's Allow gave the app, to trade once for a connection. `device_id` is the connection it was traded for.
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  device_id TEXT
) STRICT;

-- One connection, beside its `connector` device, which has the same id and goes with it.
CREATE TABLE connector_grants (
  device_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

-- A connection's access keys and refresh tokens. A refresh token is replaced at each renewal and kept a while after, so
-- that one used again can be told from one never issued.
CREATE TABLE connector_tokens (
  hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at TEXT NOT NULL,
  replaced_at TEXT
) STRICT;
CREATE INDEX connector_tokens_device ON connector_tokens (device_id);
