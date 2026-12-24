import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Device } from "@repo/contracts";
import type { OAuthClientRecord } from "../../db/repos/connectorAccess.ts";
import type { ServerData } from "../core.ts";
import { newCredential, sha256 } from "./credentials.ts";
import type { DevicesService } from "./devices.ts";

// The access an assistant app gets by signing in (docs/features/cortex.md#connecting-an-app, ADR 0035): the codes the
// owner's Allow gives it, the connection each code is traded for, and the keys that renew it. This server is its own
// authorization server; the sign-in service only said who was at the browser.

/** How long an access key works. The app renews it with its refresh token. */
export const ACCESS_KEY_MS = 60 * 60 * 1000;
/** How long the app has to trade a code. */
export const CODE_MS = 2 * 60 * 1000;
/**
 * How long a refresh token that was just replaced still renews: the answer with its successor may have been lost, or the
 * app renewed twice at once. Used later than that, it was copied, and the connection ends.
 */
export const RETRY_GRACE_MS = 5 * 60 * 1000;
/** How long a refresh token is kept: an unused connection ends after it, and a replaced one is known again until then. */
export const REFRESH_TOKEN_MS = 365 * 24 * 60 * 60 * 1000;
/**
 * Registrations kept at most. A stranger can make them, so when the list is full the one idle longest makes room: a
 * stranger's are worth nothing, and only a live connection's registration is never dropped.
 */
export const MAX_CLIENTS = 1000;
/** A registration no connection uses goes a day after it was made or last allowed. */
export const IDLE_CLIENT_MS = 24 * 60 * 60 * 1000;
/**
 * A registration this new is never dropped to make room: a real app registers and has the owner allow it within
 * minutes, which is as long as the request to connect is kept.
 */
export const FRESH_CLIENT_MS = 10 * 60 * 1000;
/** Refresh tokens a connection holds at once: two renewals at once leave two. */
const LIVE_REFRESH_TOKENS = 3;

/** An answer of the token endpoint other than tokens, in RFC 6749's words. */
export class OAuthError extends Error {
  readonly error: "invalid_request" | "invalid_client" | "invalid_grant" | "invalid_target" | "unsupported_grant_type";
  constructor(error: OAuthError["error"], description: string) {
    super(description);
    this.error = error;
  }
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
  device: Device;
}

export interface CodeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
}

export interface ConnectorAccess {
  /**
   * Registers an app that has no metadata document (RFC 7591). Throws `TooManyClientsError` when every registration
   * kept is in use or new.
   */
  register(input: { name: string; redirectUris: string[] }): OAuthClientRecord;
  /** A registered app; null for one that isn't, or was dropped. */
  registered(clientId: string): OAuthClientRecord | null;
  /** The owner allowed the app: a code to trade once, shown this once. */
  issueCode(request: CodeRequest): string;
  /** Trades a code for a new connection. */
  exchange(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string | null;
  }): IssuedTokens;
  /** Renews a connection with a refresh token, which is replaced. */
  refresh(input: { refreshToken: string; clientId: string; resource: string | null }): IssuedTokens;
  /** The resource a connection's keys were issued for; null for a device that isn't such a connection. */
  resourceOf(deviceId: string): string | null;
  /** Where a connection sends the owner back to; null for a device that isn't such a connection. */
  redirectOf(deviceId: string): string | null;
}

export class TooManyClientsError extends Error {}

interface Ended {
  ended: string;
  why: string;
}

const sameText = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** RFC 7636: 43 to 128 characters of the unreserved set. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export function createConnectorAccess(
  core: { server: Pick<ServerData, "connectors" | "devices" | "write">; now: () => Date },
  devices: Pick<DevicesService, "add" | "revoke">,
): ConnectorAccess {
  const { connectors: repo, devices: deviceRows, write } = core.server;
  const later = (ms: number) => new Date(core.now().getTime() + ms).toISOString();

  /** A fresh access key and refresh token for `deviceId`, in the write that calls it. */
  const issue = (device: Device): IssuedTokens => {
    const now = core.now().toISOString();
    repo.dropTokens(now);
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    repo.addToken({
      hash: sha256(access),
      deviceId: device.id,
      kind: "access",
      expiresAt: later(ACCESS_KEY_MS),
      replacedAt: null,
    });
    repo.addToken({
      hash: sha256(refresh),
      deviceId: device.id,
      kind: "refresh",
      expiresAt: later(REFRESH_TOKEN_MS),
      replacedAt: null,
    });
    for (const stale of repo.liveRefreshTokens(device.id).slice(LIVE_REFRESH_TOKENS)) repo.deleteToken(stale.hash);
    return {
      accessToken: `${device.id}.${access}`,
      refreshToken: `${device.id}.${refresh}`,
      expiresIn: ACCESS_KEY_MS / 1000,
      device,
    };
  };

  /**
   * Runs `fn` in a write. When it found a code or refresh token used again, someone else has it: the connection ends,
   * after the write, so the refusal doesn't roll that back.
   */
  const settle = (fn: () => IssuedTokens | Ended): IssuedTokens => {
    const result = write(fn);
    if (!("ended" in result)) return result;
    try {
      devices.revoke(result.ended);
    } catch {
      // Already gone.
    }
    console.warn(`[connect] ended a connection: ${result.why}`);
    throw new OAuthError("invalid_grant", "This connection has ended. Connect the app again.");
  };

  const split = (token: string): { id: string; secret: string } | null => {
    const dot = token.indexOf(".");
    return dot > 0 ? { id: token.slice(0, dot), secret: token.slice(dot + 1) } : null;
  };

  return {
    register({ name, redirectUris }) {
      return write(() => {
        const ago = (ms: number) => new Date(core.now().getTime() - ms).toISOString();
        repo.dropIdleClients(ago(IDLE_CLIENT_MS));
        if (repo.clientCount() >= MAX_CLIENTS && !repo.dropOldestIdleClient(ago(FRESH_CLIENT_MS))) {
          throw new TooManyClientsError();
        }
        const client: OAuthClientRecord = {
          id: newCredential().id,
          name,
          redirectUris,
          createdAt: core.now().toISOString(),
          usedAt: null,
        };
        repo.addClient(client);
        return client;
      });
    },

    registered: (clientId) => repo.client(clientId),

    issueCode(request) {
      const code = randomBytes(32).toString("base64url");
      write(() => {
        repo.dropCodes(core.now().toISOString());
        repo.addCode({ hash: sha256(code), ...request, expiresAt: later(CODE_MS), deviceId: null });
        if (repo.client(request.clientId)) repo.useClient(request.clientId, core.now().toISOString());
      });
      return code;
    },

    exchange({ code, clientId, redirectUri, codeVerifier, resource }) {
      return settle(() => {
        const hash = sha256(code);
        const found = repo.code(hash);
        if (!found || found.expiresAt <= core.now().toISOString()) {
          throw new OAuthError("invalid_grant", "The code is unknown or has expired.");
        }
        // RFC 6749 4.1.2: a code used twice was taken, so what it gave the first time goes too.
        if (found.deviceId) return { ended: found.deviceId, why: "its code was used again" };
        if (found.clientId !== clientId || found.redirectUri !== redirectUri) {
          throw new OAuthError("invalid_grant", "The code was issued to another app or for another redirect_uri.");
        }
        const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
        if (!VERIFIER.test(codeVerifier) || !sameText(challenge, found.codeChallenge)) {
          throw new OAuthError("invalid_grant", "The code_verifier doesn't match the code_challenge.");
        }
        if (resource !== null && resource !== found.resource) {
          throw new OAuthError("invalid_target", "The resource isn't the one the code was issued for.");
        }
        repo.dropOrphans();
        // In use from the start: the app trades the code at once, so the 10 minutes a new credential has don't apply.
        const { device } = devices.add({ kind: "connector", name: found.clientName, inUse: true });
        repo.spendCode(hash, device.id);
        repo.addGrant({
          deviceId: device.id,
          clientId,
          redirectUri,
          resource: found.resource,
          createdAt: core.now().toISOString(),
        });
        return issue(device);
      });
    },

    refresh({ refreshToken, clientId, resource }) {
      return settle(() => {
        const parts = split(refreshToken);
        const grant = parts ? repo.grant(parts.id) : null;
        const device = parts ? deviceRows.get(parts.id) : null;
        if (!parts || !grant || device?.kind !== "connector") {
          throw new OAuthError("invalid_grant", "This connection has ended. Connect the app again.");
        }
        const hash = sha256(parts.secret);
        const token = repo.token(parts.id, hash);
        const now = core.now();
        if (token?.kind !== "refresh" || token.expiresAt <= now.toISOString()) {
          throw new OAuthError("invalid_grant", "The refresh token is unknown or has expired.");
        }
        if (grant.clientId !== clientId) {
          throw new OAuthError("invalid_grant", "The refresh token was issued to another app.");
        }
        if (resource !== null && resource !== grant.resource) {
          throw new OAuthError("invalid_target", "The resource isn't the one this connection was made for.");
        }
        if (token.replacedAt && now.getTime() - Date.parse(token.replacedAt) > RETRY_GRACE_MS) {
          return { ended: parts.id, why: "a refresh token was used again after it was replaced" };
        }
        repo.replaceToken(hash, now.toISOString());
        const { id, kind, name, createdAt, lastUsedAt, expiresAt, canManage } = device;
        return issue({ id, kind, name, createdAt, lastUsedAt, expiresAt, canManage });
      });
    },

    resourceOf: (deviceId) => repo.grant(deviceId)?.resource ?? null,
    redirectOf: (deviceId) => repo.grant(deviceId)?.redirectUri ?? null,
  };
}
