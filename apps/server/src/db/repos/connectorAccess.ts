import type { Sql } from "./sql.ts";

// What an app connected by signing in holds (ADR 0035): the apps that registered, the codes the owner's Allow gave, and
// each connection's keys. Hashes only. In the server's database, or a board's where there is none (migration 079).

export interface OAuthClientRecord {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: string;
  usedAt: string | null;
}

export interface OAuthCodeRecord {
  hash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAt: string;
  /** The connection it was traded for; null until then. */
  deviceId: string | null;
}

export interface ConnectorGrantRecord {
  deviceId: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  createdAt: string;
}

export type ConnectorTokenKind = "access" | "refresh";

export interface ConnectorTokenRecord {
  hash: string;
  deviceId: string;
  kind: ConnectorTokenKind;
  expiresAt: string;
  replacedAt: string | null;
}

interface ClientRow {
  id: string;
  name: string;
  redirect_uris_json: string;
  created_at: string;
  used_at: string | null;
}

interface CodeRow {
  hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  expires_at: string;
  device_id: string | null;
}

interface GrantRow {
  device_id: string;
  client_id: string;
  redirect_uri: string;
  resource: string;
  created_at: string;
}

interface TokenRow {
  hash: string;
  device_id: string;
  kind: ConnectorTokenKind;
  expires_at: string;
  replaced_at: string | null;
}

const clientOf = (r: ClientRow): OAuthClientRecord => ({
  id: r.id,
  name: r.name,
  redirectUris: JSON.parse(r.redirect_uris_json) as string[],
  createdAt: r.created_at,
  usedAt: r.used_at,
});

const codeOf = (r: CodeRow): OAuthCodeRecord => ({
  hash: r.hash,
  clientId: r.client_id,
  clientName: r.client_name,
  redirectUri: r.redirect_uri,
  codeChallenge: r.code_challenge,
  resource: r.resource,
  expiresAt: r.expires_at,
  deviceId: r.device_id,
});

const grantOf = (r: GrantRow): ConnectorGrantRecord => ({
  deviceId: r.device_id,
  clientId: r.client_id,
  redirectUri: r.redirect_uri,
  resource: r.resource,
  createdAt: r.created_at,
});

const tokenOf = (r: TokenRow): ConnectorTokenRecord => ({
  hash: r.hash,
  deviceId: r.device_id,
  kind: r.kind,
  expiresAt: r.expires_at,
  replacedAt: r.replaced_at,
});

/** A registration no connection uses, last made or allowed at or before the one parameter. */
const IDLE_CLIENT = "coalesce(used_at, created_at) <= ? AND id NOT IN (SELECT client_id FROM connector_grants)";

export function createConnectorAccessRepo(sql: Sql) {
  return {
    client(id: string): OAuthClientRecord | null {
      const row = sql.get<ClientRow>("SELECT * FROM oauth_clients WHERE id = ?", id);
      return row ? clientOf(row) : null;
    },
    clientCount(): number {
      return sql.get<{ n: number }>("SELECT count(*) AS n FROM oauth_clients")!.n;
    },
    addClient(c: OAuthClientRecord): void {
      sql.insert("oauth_clients", {
        id: c.id,
        name: c.name,
        redirect_uris_json: JSON.stringify(c.redirectUris),
        created_at: c.createdAt,
        used_at: c.usedAt,
      });
    },
    useClient(id: string, at: string): void {
      sql.run("UPDATE oauth_clients SET used_at = ? WHERE id = ?", at, id);
    },
    /** Registrations no connection uses, last made or allowed before `before`: a stranger's, or a revoked app's. */
    dropIdleClients(before: string): void {
      sql.run(`DELETE FROM oauth_clients WHERE ${IDLE_CLIENT}`, before);
    },
    /** Drops the registration idle longest, if one has been idle since `before`. Whether there was one. */
    dropOldestIdleClient(before: string): boolean {
      const row = sql.get<{ id: string }>(
        `SELECT id FROM oauth_clients WHERE ${IDLE_CLIENT} ORDER BY coalesce(used_at, created_at), created_at LIMIT 1`,
        before,
      );
      if (!row) return false;
      sql.run("DELETE FROM oauth_clients WHERE id = ?", row.id);
      return true;
    },

    addCode(c: OAuthCodeRecord): void {
      sql.insert("oauth_codes", {
        hash: c.hash,
        client_id: c.clientId,
        client_name: c.clientName,
        redirect_uri: c.redirectUri,
        code_challenge: c.codeChallenge,
        resource: c.resource,
        expires_at: c.expiresAt,
        device_id: c.deviceId,
      });
    },
    code(hash: string): OAuthCodeRecord | null {
      const row = sql.get<CodeRow>("SELECT * FROM oauth_codes WHERE hash = ?", hash);
      return row ? codeOf(row) : null;
    },
    /** Marks a code as traded for `deviceId`. Returns false when it already was: two trades at once. */
    spendCode(hash: string, deviceId: string): boolean {
      return (
        Number(
          sql.run("UPDATE oauth_codes SET device_id = ? WHERE hash = ? AND device_id IS NULL", deviceId, hash).changes,
        ) === 1
      );
    },
    /** Codes that ran out before `before`, traded or not: one older than that can't be told from a wrong one. */
    dropCodes(before: string): void {
      sql.run("DELETE FROM oauth_codes WHERE expires_at <= ?", before);
    },

    addGrant(g: ConnectorGrantRecord): void {
      sql.insert("connector_grants", {
        device_id: g.deviceId,
        client_id: g.clientId,
        redirect_uri: g.redirectUri,
        resource: g.resource,
        created_at: g.createdAt,
      });
    },
    grant(deviceId: string): ConnectorGrantRecord | null {
      const row = sql.get<GrantRow>("SELECT * FROM connector_grants WHERE device_id = ?", deviceId);
      return row ? grantOf(row) : null;
    },
    grants(): ConnectorGrantRecord[] {
      return sql.all<GrantRow>("SELECT * FROM connector_grants").map(grantOf);
    },

    addToken(t: ConnectorTokenRecord): void {
      sql.insert("connector_tokens", {
        hash: t.hash,
        device_id: t.deviceId,
        kind: t.kind,
        expires_at: t.expiresAt,
        replaced_at: t.replacedAt,
      });
    },
    token(deviceId: string, hash: string): ConnectorTokenRecord | null {
      const row = sql.get<TokenRow>("SELECT * FROM connector_tokens WHERE device_id = ? AND hash = ?", deviceId, hash);
      return row ? tokenOf(row) : null;
    },
    /** The first renewal with it; later ones within the grace keep the first time. */
    replaceToken(hash: string, at: string): void {
      sql.run("UPDATE connector_tokens SET replaced_at = ? WHERE hash = ? AND replaced_at IS NULL", at, hash);
    },
    /** Refresh tokens of a connection that haven't been replaced, newest first. */
    liveRefreshTokens(deviceId: string): ConnectorTokenRecord[] {
      return sql
        .all<TokenRow>(
          "SELECT * FROM connector_tokens WHERE device_id = ? AND kind = 'refresh' AND replaced_at IS NULL ORDER BY rowid DESC",
          deviceId,
        )
        .map(tokenOf);
    },
    deleteToken(hash: string): void {
      sql.run("DELETE FROM connector_tokens WHERE hash = ?", hash);
    },
    dropTokens(before: string): void {
      sql.run("DELETE FROM connector_tokens WHERE expires_at <= ?", before);
    },

    /** Everything of a connection, as its device goes. */
    deleteConnection(deviceId: string): void {
      sql.run("DELETE FROM connector_tokens WHERE device_id = ?", deviceId);
      sql.run("DELETE FROM connector_grants WHERE device_id = ?", deviceId);
    },
    /** What is left of connections whose device went another way (an older version revoked it). */
    dropOrphans(): void {
      sql.run("DELETE FROM connector_tokens WHERE device_id NOT IN (SELECT id FROM devices)");
      sql.run("DELETE FROM connector_grants WHERE device_id NOT IN (SELECT id FROM devices)");
    },
  };
}
export type ConnectorAccessRepo = ReturnType<typeof createConnectorAccessRepo>;
