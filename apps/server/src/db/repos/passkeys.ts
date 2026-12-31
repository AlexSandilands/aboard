import type { Sql } from "./sql.ts";

// The owner's passkeys and the one-time setup codes (migration 084). In the server's database, or a board's where
// there is none.

export interface PasskeyRecord {
  id: string;
  /** base64url, as the browser names it. */
  credentialId: string;
  /** The COSE public key, base64url. */
  publicKey: string;
  counter: number;
  transports: string[];
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface PasskeyRow {
  id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports_json: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

const recordOf = (r: PasskeyRow): PasskeyRecord => ({
  id: r.id,
  credentialId: r.credential_id,
  publicKey: r.public_key,
  counter: r.counter,
  transports: JSON.parse(r.transports_json) as string[],
  name: r.name,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

export function createPasskeysRepo(sql: Sql) {
  return {
    list: (): PasskeyRecord[] => sql.all<PasskeyRow>("SELECT * FROM passkeys ORDER BY created_at, rowid").map(recordOf),
    get(id: string): PasskeyRecord | null {
      const row = sql.get<PasskeyRow>("SELECT * FROM passkeys WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    byCredential(credentialId: string): PasskeyRecord | null {
      const row = sql.get<PasskeyRow>("SELECT * FROM passkeys WHERE credential_id = ?", credentialId);
      return row ? recordOf(row) : null;
    },
    count: (): number => sql.get<{ n: number }>("SELECT count(*) AS n FROM passkeys")!.n,
    insert(p: PasskeyRecord): void {
      sql.insert("passkeys", {
        id: p.id,
        credential_id: p.credentialId,
        public_key: p.publicKey,
        counter: p.counter,
        transports_json: JSON.stringify(p.transports),
        name: p.name,
        created_at: p.createdAt,
        last_used_at: p.lastUsedAt,
      });
    },
    used(id: string, counter: number, at: string): void {
      sql.run("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?", counter, at, id);
    },
    rename(id: string, name: string): void {
      sql.run("UPDATE passkeys SET name = ? WHERE id = ?", name, id);
    },
    /** Every passkey, as a server moves to another host name, where none of them signs in. */
    removeAll(): void {
      sql.run("DELETE FROM passkeys");
    },
    remove(id: string): boolean {
      return Number(sql.run("DELETE FROM passkeys WHERE id = ?", id).changes) > 0;
    },
    /** Drops every setup code: none adds a passkey until a new one is made. */
    clearSetupCodes(): void {
      sql.run("DELETE FROM passkey_setup_codes");
    },
    /** Puts `hash` in place of every code there was. */
    replaceSetupCode(hash: string, expiresAt: string): void {
      sql.run("DELETE FROM passkey_setup_codes");
      sql.run("INSERT INTO passkey_setup_codes (hash, expires_at) VALUES (?, ?)", hash, expiresAt);
    },
    /** Takes the code with `hash` if it hasn't expired at `now`: true once, and never again. */
    takeSetupCode(hash: string, now: string): boolean {
      const taken = Number(
        sql.run("DELETE FROM passkey_setup_codes WHERE hash = ? AND expires_at > ?", hash, now).changes,
      );
      return taken > 0;
    },
    /** Whether `hash` is the live code at `now`, leaving it there. */
    setupCodeLive: (hash: string, now: string): boolean =>
      sql.get<{ n: number }>(
        "SELECT count(*) AS n FROM passkey_setup_codes WHERE hash = ? AND expires_at > ?",
        hash,
        now,
      )!.n > 0,
    /** Whether `hash` is the code there is, and it ran out at `now` unused: not taken, nor replaced by another. */
    setupCodeLapsed: (hash: string, now: string): boolean =>
      sql.get<{ n: number }>(
        "SELECT count(*) AS n FROM passkey_setup_codes WHERE hash = ? AND expires_at <= ?",
        hash,
        now,
      )!.n > 0,
    /** Whether a code is waiting, unexpired, for `now`. */
    setupCodeWaiting: (now: string): boolean =>
      sql.get<{ n: number }>("SELECT count(*) AS n FROM passkey_setup_codes WHERE expires_at > ?", now)!.n > 0,
  };
}
export type PasskeysRepo = ReturnType<typeof createPasskeysRepo>;
