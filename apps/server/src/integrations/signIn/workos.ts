import { z } from "zod";
import type { RedirectSignIn } from "./types.ts";

// WorkOS AuthKit over its REST API (https://workos.com/docs/reference/authkit/authentication). Its hosted page does the
// signing in; which ways it offers (a passkey, a code by email) is set in its dashboard (docs/features/cortex.md).

const API = "https://api.workos.com/user_management";
const TIMEOUT_MS = 15_000;

const Authenticated = z.object({
  user: z.object({ email: z.string(), email_verified: z.boolean() }),
  /** Set when someone with access to the WorkOS dashboard signed in as the user. */
  impersonator: z.unknown().optional(),
});

export function createWorkosProvider(
  { apiKey, clientId }: { apiKey: string; clientId: string },
  fetchImpl: typeof fetch = fetch,
): RedirectSignIn {
  return {
    kind: "redirect",
    authorizationUrl({ state, codeChallenge, redirectUrl }) {
      const url = new URL(`${API}/authorize`);
      url.search = new URLSearchParams({
        response_type: "code",
        provider: "authkit",
        client_id: clientId,
        redirect_uri: redirectUrl,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        // Asks for the passkey each time. AuthKit keeps a session of its own, which would otherwise sign a browser
        // straight back in after the owner signed it out or revoked it.
        max_age: "0",
      }).toString();
      return url.href;
    },

    async exchange({ code, codeVerifier }) {
      const res = await fetchImpl(`${API}/authenticate`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: apiKey,
          code,
          code_verifier: codeVerifier,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // Its code only: the rest of the body may name the account, and this ends up in the log.
        const reason = z
          .object({ error: z.string() })
          .or(z.object({ code: z.string() }))
          .safeParse(body);
        const named = reason.success ? Object.values(reason.data)[0] : "no reason given";
        throw new Error(`WorkOS answered ${res.status} (${String(named).slice(0, 80)})`);
      }
      const parsed = Authenticated.safeParse(body);
      if (!parsed.success) throw new Error("WorkOS answered without an account");
      if (parsed.data.impersonator) throw new Error("WorkOS says someone else is signed in as this account");
      return { email: parsed.data.user.email, emailVerified: parsed.data.user.email_verified };
    },
  };
}
