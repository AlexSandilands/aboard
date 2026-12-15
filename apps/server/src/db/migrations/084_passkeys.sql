-- The owner's passkeys, on a Cortex that signs in with them (docs/features/cortex.md#passkeys). The server's own
-- database has the same tables (db/serverDatabase.ts); a board's are used only where there is no server's, as with
-- devices. Not part of a backup: a passkey is the server's, as its devices are.

-- Each passkey's public key, as the authenticator gave it when it was added. The private key never leaves it.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  -- The credential's id, base64url: what the browser names when it signs in with it.
  credential_id TEXT NOT NULL UNIQUE,
  -- The COSE public key, base64url.
  public_key TEXT NOT NULL,
  -- The authenticator's signature counter as last seen; one that goes back is a copied key. Many stay at 0.
  counter INTEGER NOT NULL,
  -- How the browser reached it (usb, internal, hybrid...), as a JSON list, to offer it the same way.
  transports_json TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
) STRICT;

-- The one-time links that add a passkey without signing in: the first, or one after every passkey is lost. Hashes
-- only; a new one takes the place of the last.
CREATE TABLE passkey_setup_codes (
  hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
) STRICT;
