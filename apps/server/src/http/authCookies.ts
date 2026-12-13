import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import { BRAND } from "@repo/contracts";
import { z } from "zod";

// The two cookies of a cloud server (ADR 0026). `__Host-` (hono's "host" prefix) keeps another site on the host's
// domain from setting one here. Both are signed with the cookie secret, so a new secret makes every old cookie void.

const OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  path: "/",
  prefix: "host",
} as const satisfies CookieOptions;

const SESSION = `${BRAND.id}-session`;
const SIGNING_IN = `${BRAND.id}-signing-in`;
/** How long the owner may take at the sign-in service. */
const SIGNING_IN_SECONDS = 10 * 60;

/** Each cookie has a key of its own, so one can't be passed off as the other. */
const keyOf = (secret: string, name: string) => `${name}:${secret}`;

/** What this browser has to bring back from the sign-in service: proof that the same browser set out. */
const SigningIn = z.object({ state: z.string(), codeVerifier: z.string(), returnTo: z.string() });
export type SigningIn = z.infer<typeof SigningIn>;

export const setSessionCookie = (c: Context, secret: string, token: string, expiresAt: string) =>
  setSignedCookie(c, SESSION, token, keyOf(secret, SESSION), { ...OPTIONS, expires: new Date(expiresAt) });

export const readSessionCookie = async (c: Context, secret: string): Promise<string | null> =>
  (await getSignedCookie(c, keyOf(secret, SESSION), SESSION, "host")) || null;

export const clearSessionCookie = (c: Context) => void deleteCookie(c, SESSION, OPTIONS);

export const setSigningInCookie = (c: Context, secret: string, value: SigningIn) =>
  setSignedCookie(c, SIGNING_IN, JSON.stringify(value), keyOf(secret, SIGNING_IN), {
    ...OPTIONS,
    maxAge: SIGNING_IN_SECONDS,
  });

/** Reads the cookie and clears it: it is good for one way back. */
export async function takeSigningInCookie(c: Context, secret: string): Promise<SigningIn | null> {
  const value = await getSignedCookie(c, keyOf(secret, SIGNING_IN), SIGNING_IN, "host");
  deleteCookie(c, SIGNING_IN, OPTIONS);
  if (!value) return null;
  try {
    return SigningIn.parse(JSON.parse(value));
  } catch {
    return null;
  }
}
