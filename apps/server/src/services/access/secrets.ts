import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { AppError } from "../../errors.ts";
import type { SecretsRepo } from "../../db/repos/secrets.ts";
import type { Core } from "../core.ts";

// Credentials a cloud server makes or is given and has to keep (docs/features/cortex.md#secrets). They are in the
// database, so they come back with it from the bucket, but encrypted with a key made from the cookie secret, which is
// only in the host's settings: the database or a copy of it opens nothing. A service that holds one never returns it
// from a method that a route or an MCP tool answers with, and no dump has the table.

const VERSION = "v1";
const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The salt of a board's own secrets, and of the server's (`server.sqlite`). */
export const BOARD_SECRETS_SALT = "secrets";
export const SERVER_SECRETS_SALT = "server-secrets";

/** `unreadable`: it was sealed with another cookie secret than the server has now, and is as good as lost. */
export type Secret = { state: "none" } | { state: "unreadable" } | { state: "ok"; value: string };

export interface SecretsService {
  get(name: string): Secret;
  /** Stores the value, in place of one that is there. Throws where there is nothing to encrypt it with. */
  set(name: string, value: string): void;
  remove(name: string): void;
}

/** `cookieSecret`: the server's, or null on a runner, which has none and keeps no secrets here. */
export function createSecretsService(
  core: Pick<Core, "repos" | "now" | "write">,
  cookieSecret: string | null,
): SecretsService {
  return createSealedStore(
    { repo: core.repos.secrets, write: (fn) => core.write(() => fn()), now: core.now },
    cookieSecret,
    BOARD_SECRETS_SALT,
  );
}

/**
 * The same store on the server's own database (`server.sqlite`), for what every board shares, such as the GitHub App
 * (ADR 0034). Its keys are apart from a board's, so a value can't be moved from one table to the other.
 */
export function createServerSecretsService(
  core: Pick<Core, "server" | "now">,
  cookieSecret: string | null,
): SecretsService {
  return createSealedStore(
    { repo: core.server.secrets, write: core.server.write, now: core.now },
    cookieSecret,
    SERVER_SECRETS_SALT,
  );
}

// Apart from what the same secret signs. Each name has a key of its own, so one's value can't stand in for another's.
const keyOf = (cookieSecret: string, salt: string, name: string) =>
  Buffer.from(hkdfSync("sha256", cookieSecret, salt, `${VERSION}:${name}`, 32));

/** `value` sealed as the store with `salt` keeps it, under `cookieSecret`: for a server move, which seals it again (ADR 0043). */
export function sealSecret(cookieSecret: string, salt: string, name: string, value: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, keyOf(cookieSecret, salt, name), iv, { authTagLength: TAG_BYTES });
  const data = Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${VERSION}.${data.toString("base64url")}`;
}

/** For either of them, or a board's opened by itself (cortexBackup/takeOver.ts). */
export function createSealedStore(
  store: { repo: SecretsRepo; write: <T>(fn: () => T) => T; now: () => Date },
  cookieSecret: string | null,
  salt: string,
): SecretsService {
  const repo = store.repo;
  const keyFor = (name: string) => (cookieSecret === null ? null : keyOf(cookieSecret, salt, name));

  return {
    get(name) {
      const sealed = repo.get(name);
      if (sealed === null) return { state: "none" };
      const key = keyFor(name);
      const [version, data] = sealed.split(".");
      if (!key || version !== VERSION || !data) return { state: "unreadable" };
      const bytes = Buffer.from(data, "base64url");
      try {
        const decipher = createDecipheriv(CIPHER, key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
        decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
        const value = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
        return { state: "ok", value: value.toString("utf8") };
      } catch {
        return { state: "unreadable" };
      }
    },

    set(name, value) {
      if (cookieSecret === null) {
        throw new AppError("VALIDATION", "Only a server in the cloud keeps credentials of its own");
      }
      const sealed = sealSecret(cookieSecret, salt, name, value);
      store.write(() => repo.set(name, sealed, store.now().toISOString()));
    },

    remove: (name) => store.write(() => repo.remove(name)),
  };
}
