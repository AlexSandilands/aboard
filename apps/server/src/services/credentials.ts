import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The credentials this server issues, to a paired board (fleetAuth.ts) and to the devices of a cloud board
// (devices.ts): `<id>.<secret>`, where the id finds the row and only the secret's hash is stored.

/** A credential's `last_used_at` is for the user to read, so it is written at most this often. */
export const TOUCH_INTERVAL_MS = 60 * 1000;

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A new credential of 256 random bits. `token` is the whole of it, to hand over once. */
export function newCredential(): { id: string; token: string; secretHash: string } {
  const id = randomBytes(9).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  return { id, token: `${id}.${secret}`, secretHash: sha256(secret) };
}

/** The stored record `token` proves, or null for one that is malformed, unknown or wrong. */
export function recordFor<R extends { secretHash: string }>(token: string, find: (id: string) => R | null): R | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const record = find(token.slice(0, dot));
  if (!record) return null;
  const given = Buffer.from(sha256(token.slice(dot + 1)), "hex");
  const stored = Buffer.from(record.secretHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored) ? record : null;
}
