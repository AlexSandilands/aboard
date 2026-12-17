-- How far the owner trusts a machine's agents (ADR 0046), on its credential: revoking it, or joining again with a new
-- one, starts over at ask. The server's own table has it too (db/serverDatabase.ts); this one is what a board alone
-- uses.
ALTER TABLE devices ADD COLUMN trust TEXT NOT NULL DEFAULT 'ask';
