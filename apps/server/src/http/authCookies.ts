import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, generateSignedCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import { BRAND } from "@repo/contracts";
import { z } from "zod";
import type { SignInConfig } from "../signInConfig.ts";

// The cookies of a cloud server (ADR 0026). `__Host-` (hono's "host" prefix) keeps another site on the host's
// domain from setting one here. All are signed with the cookie secret, so a new secret makes every old cookie void.

const OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  path: "/",
  prefix: "host",
} as const satisfies CookieOptions;

const SESSION = `${BRAND.id}-session`;
const SIGNING_IN = `${BRAND.id}-signing-in`;
/**
 * A new passkey's challenge. Not in the signing-in cookie, which opening the board in another tab sets again: the passkey
 * would be made on the device, then refused here.
 */
const ADDING_PASSKEY = `${BRAND.id}-adding-passkey`;
const CONNECTING = `${BRAND.id}-connecting`;
/** How long the owner may take at the sign-in service. */
const SIGNING_IN_SECONDS = 10 * 60;

/** Each cookie has a key of its own, so one can't be passed off as the other. */
const keyOf = (secret: string, name: string) => `${name}:${secret}`;

type Keys = Pick<SignInConfig, "cookieSecret" | "ownerEmail">;
/** Of the owner it was given to as well: naming another owner signs the last one's browsers out. */
const sessionKey = ({ cookieSecret, ownerEmail }: Keys) => keyOf(`${ownerEmail}:${cookieSecret}`, SESSION);

/** What this browser has to bring back from the sign-in service: proof that the same browser set out. */
const SigningIn = z.object({
  state: z.string(),
  codeVerifier: z.string(),
  returnTo: z.string(),
  /** OpenID Connect's: the ID token has to name it, so one can't be replayed into this sign-in. */
  nonce: z.string().optional(),
  /** Set when the owner signs in to connect an app: the `nonce` of the connecting cookie it is for. */
  connect: z.string().optional(),
});
export type SigningIn = z.infer<typeof SigningIn>;

export const setSessionCookie = (c: Context, keys: Keys, token: string, expiresAt: string) =>
  setSignedCookie(c, SESSION, token, sessionKey(keys), { ...OPTIONS, expires: new Date(expiresAt) });

/**
 * The session cookie as a header would set it, for the desktop app to set in its own window (ADR 0036): it trades a code
 * for it from outside that window, so a Set-Cookie header wouldn't reach the window's cookies.
 */
export async function sessionCookieFor(
  keys: Keys,
  token: string,
  expiresAt: string,
): Promise<{ name: string; value: string }> {
  const header = await generateSignedCookie(SESSION, token, sessionKey(keys), {
    ...OPTIONS,
    expires: new Date(expiresAt),
  });
  const pair = header.split(";")[0]!;
  const at = pair.indexOf("=");
  return { name: pair.slice(0, at), value: pair.slice(at + 1) };
}

export const readSessionCookie = async (c: Context, keys: Keys): Promise<string | null> =>
  (await getSignedCookie(c, sessionKey(keys), SESSION, "host")) || null;

export const clearSessionCookie = (c: Context) => void deleteCookie(c, SESSION, OPTIONS);

/**
 * When it was set, in ms. A browser drops the cookie after `maxAge`, but a copy of it doesn't: this is what ends it on
 * the server, so a passkey's answer taken with it can't be brought back later.
 */
const Stamped = SigningIn.extend({ at: z.number() });
/** A sign-in on its way, and when it began. */
export type StampedSigningIn = z.infer<typeof Stamped>;

const setStamped = (c: Context, name: string, secret: string, value: SigningIn) =>
  setSignedCookie(c, name, JSON.stringify({ ...value, at: Date.now() }), keyOf(secret, name), {
    ...OPTIONS,
    maxAge: SIGNING_IN_SECONDS,
  });

export const setSigningInCookie = (c: Context, secret: string, value: SigningIn) =>
  setStamped(c, SIGNING_IN, secret, value);

export const setAddingPasskeyCookie = (c: Context, secret: string, value: SigningIn) =>
  setStamped(c, ADDING_PASSKEY, secret, value);

function parseSigningIn(value: string | false | undefined): StampedSigningIn | null {
  if (!value) return null;
  try {
    const signingIn = Stamped.parse(JSON.parse(value));
    const age = Date.now() - signingIn.at;
    return age >= 0 && age <= SIGNING_IN_SECONDS * 1000 ? signingIn : null;
  } catch {
    return null;
  }
}

/** Reads the cookie and clears it: it is good for one way back. */
async function takeStamped(c: Context, name: string, secret: string): Promise<StampedSigningIn | null> {
  const value = await getSignedCookie(c, keyOf(secret, name), name, "host");
  deleteCookie(c, name, OPTIONS);
  return parseSigningIn(value);
}

export const takeSigningInCookie = (c: Context, secret: string) => takeStamped(c, SIGNING_IN, secret);

export const takeAddingPasskeyCookie = (c: Context, secret: string) => takeStamped(c, ADDING_PASSKEY, secret);

/**
 * An app's request to connect (ADR 0035), while the owner signs in and decides. It is good for ten minutes, for this
 * browser only, and `signedIn` says the owner has just signed in for it. `nonce` is what the confirm page posts back.
 */
const Connecting = z.object({
  nonce: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  redirectUri: z.string(),
  state: z.string().nullable(),
  codeChallenge: z.string(),
  resource: z.string(),
  signedIn: z.boolean(),
  /**
   * When the app asked, in ms. The browser drops the cookie after ten minutes, but a copy of it doesn't: this ends it on
   * the server too (U-G2). Kept when the cookie is set again on the way back from signing in.
   */
  at: z.number(),
  /**
   * The process that set it. The answers given are remembered in memory, so a cookie from before the server started
   * again could give a second one: it gives none, and the app starts again (R5).
   */
  boot: z.string(),
});
export type Connecting = z.infer<typeof Connecting>;

/** This process, for the connecting cookies it sets. */
const BOOT = randomUUID();

export const setConnectingCookie = (
  c: Context,
  secret: string,
  value: Omit<Connecting, "at" | "boot"> & { at?: number },
) => {
  const at = value.at ?? Date.now();
  const left = Math.max(0, Math.ceil(SIGNING_IN_SECONDS - (Date.now() - at) / 1000));
  return setSignedCookie(c, CONNECTING, JSON.stringify({ ...value, at, boot: BOOT }), keyOf(secret, CONNECTING), {
    ...OPTIONS,
    maxAge: left,
  });
};

export async function readConnectingCookie(c: Context, secret: string): Promise<Connecting | null> {
  const value = await getSignedCookie(c, keyOf(secret, CONNECTING), CONNECTING, "host");
  if (!value) return null;
  try {
    const connecting = Connecting.parse(JSON.parse(value));
    return connecting.boot === BOOT && live(connecting, Date.now()) && !usedConnecting.has(connecting.nonce)
      ? connecting
      : null;
  } catch {
    return null;
  }
}

/** Whether a connecting cookie's ten minutes have not run out at `now`. */
const live = (connecting: Connecting, now: number): boolean =>
  now >= connecting.at && now < connecting.at + SIGNING_IN_SECONDS * 1000;

/** The connecting cookies that have had their answer, until they would have run out anyway: each gives one. */
const usedConnecting = new Map<string, number>();

/**
 * Marks a connecting cookie's answer given, so a copy of it gives no second one. False when it was given already, or its
 * time ran out: checked again here, as the answer is given, since a slow form may arrive after the cookie was read.
 */
export function useConnecting(connecting: Connecting): boolean {
  const now = Date.now();
  if (connecting.boot !== BOOT || !live(connecting, now)) return false;
  for (const [nonce, until] of usedConnecting) if (until <= now) usedConnecting.delete(nonce);
  if (usedConnecting.has(connecting.nonce)) return false;
  usedConnecting.set(connecting.nonce, connecting.at + SIGNING_IN_SECONDS * 1000);
  return true;
}

export const clearConnectingCookie = (c: Context) => void deleteCookie(c, CONNECTING, OPTIONS);
