import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { z } from "zod";
import type { RedirectSignIn, SignedInAccount } from "./types.ts";

// Any OpenID Connect provider the owner brings (docs/features/cortex.md#openid-connect): Google, Authentik, Pocket ID,
// Keycloak. The authorization code flow with PKCE, a nonce, and the ID token checked here: its signature by the
// provider's published keys, who issued it, for whom, until when, and for which sign-in.

const TIMEOUT_MS = 15_000;
/** How far apart this server's clock and the provider's may be. */
const CLOCK_TOLERANCE_S = 60;
/** The most time a sign-in may take at the provider: the signing-in cookie that waits for it lasts ten minutes. */
const SIGN_IN_S = 10 * 60;

const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});
type Discovery = z.infer<typeof Discovery>;

const Tokens = z.object({ id_token: z.string() });

/** Without a trailing slash, which providers write differently in their settings and in their documents. */
const bare = (url: string) => url.replace(/\/+$/, "");

/** An https address, or http on this computer for a provider being tried there. */
function endpoint(value: string, what: string): string {
  const url = URL.parse(value);
  const local = url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local)) throw new Error(`The provider's ${what} isn't an https address`);
  return url.href;
}

export function createOidcProvider(
  { issuer, clientId, clientSecret }: { issuer: string; clientId: string; clientSecret: string },
  fetchImpl: typeof fetch = fetch,
): RedirectSignIn {
  const get = async (url: string, what: string): Promise<unknown> => {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`The provider answered ${res.status} for its ${what}`);
    return res.json();
  };

  // Read once and kept: a provider's endpoints don't move while the server runs. One that failed is asked again.
  let discovery: Promise<Discovery> | null = null;
  const discover = (): Promise<Discovery> =>
    (discovery ??= (async () => {
      const parsed = Discovery.safeParse(
        await get(`${bare(issuer)}/.well-known/openid-configuration`, "configuration"),
      );
      if (!parsed.success) throw new Error("The provider's configuration isn't OpenID Connect's");
      // The document has to be the issuer's own (OpenID Connect Discovery 4.3).
      if (bare(parsed.data.issuer) !== bare(issuer))
        throw new Error("The provider's configuration names another issuer");
      return {
        ...parsed.data,
        authorization_endpoint: endpoint(parsed.data.authorization_endpoint, "authorization endpoint"),
        token_endpoint: endpoint(parsed.data.token_endpoint, "token endpoint"),
        jwks_uri: endpoint(parsed.data.jwks_uri, "keys"),
      };
    })().catch((error: unknown) => {
      discovery = null;
      throw error;
    }));

  // The keys, read again once when a token is signed with one that isn't among them: the provider has rotated them.
  let keys: ReturnType<typeof createLocalJWKSet> | null = null;
  const readKeys = async (config: Discovery) => {
    keys = createLocalJWKSet((await get(config.jwks_uri, "keys")) as JSONWebKeySet);
    return keys;
  };

  const verify = async (idToken: string, config: Discovery): Promise<JWTPayload> => {
    const options = {
      issuer: config.issuer,
      audience: clientId,
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ["exp", "iat", "sub"],
    };
    try {
      return (await jwtVerify(idToken, keys ?? (await readKeys(config)), options)).payload;
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      return (await jwtVerify(idToken, await readKeys(config), options)).payload;
    }
  };

  return {
    kind: "redirect",

    async authorizationUrl({ state, codeChallenge, nonce, redirectUrl }) {
      const url = new URL((await discover()).authorization_endpoint);
      for (const [name, value] of Object.entries({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUrl,
        scope: "openid email",
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        // Signs in again each time rather than with the provider's own session, which would sign a browser straight
        // back in after the owner signed it out. `prompt=login` would say it too, but some providers (Google) refuse it.
        max_age: "0",
      })) {
        url.searchParams.set(name, value);
      }
      return url.href;
    },

    async exchange({ code, codeVerifier, nonce, redirectUrl }): Promise<SignedInAccount> {
      const config = await discover();
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUrl,
        code_verifier: codeVerifier,
        client_id: clientId,
      });
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      // Basic unless the provider says it takes only the secret in the body (RFC 6749 2.3.1, OpenID Connect Core 9).
      const methods = config.token_endpoint_auth_methods_supported;
      if (!methods || methods.includes("client_secret_basic")) {
        const encode = (part: string) => encodeURIComponent(part);
        headers.authorization = `Basic ${Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString("base64")}`;
      } else {
        body.set("client_secret", clientSecret);
      }
      const res = await fetchImpl(config.token_endpoint, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // Its code only: the rest may name the account, and this ends up in the log.
        const reason = z.object({ error: z.string() }).safeParse(answer);
        throw new Error(
          `The provider answered ${res.status} (${reason.success ? reason.data.error.slice(0, 80) : "no reason given"})`,
        );
      }
      const tokens = Tokens.safeParse(answer);
      if (!tokens.success) throw new Error("The provider answered without an ID token");
      let claims: JWTPayload;
      try {
        claims = await verify(tokens.data.id_token, config);
      } catch (error) {
        throw new Error(
          `The provider's ID token didn't verify (${error instanceof errors.JOSEError ? error.code : "unreadable"})`,
          { cause: error },
        );
      }
      // Made for this sign-in, so one taken from another can't be replayed into it.
      if (claims.nonce !== nonce) throw new Error("The provider's ID token is for another sign-in");
      // Given to another app as well, it has to say this one is the one it was given to (OpenID Connect Core 3.1.3.7).
      if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId) {
        throw new Error("The provider's ID token was given to another app");
      }
      // Asked with `max_age=0`, a provider says when the owner signed in (Core 3.1.2.1). One that signed them in long
      // before this sign-in began didn't ask again, as a connecting app's fresh sign-in needs. A provider that leaves
      // it out can't be checked, and is taken at its word.
      if (typeof claims.auth_time === "number") {
        const age = Math.floor(Date.now() / 1000) - claims.auth_time;
        if (age > SIGN_IN_S + CLOCK_TOLERANCE_S) {
          throw new Error("The provider signed in with an earlier sign-in instead of asking again (auth_time)");
        }
      }
      if (typeof claims.email !== "string") {
        throw new Error("The provider's ID token has no email: allow the app the email scope");
      }
      // Some providers write it as a string.
      const verified = claims.email_verified === true || claims.email_verified === "true";
      return { email: claims.email, emailVerified: verified };
    },
  };
}
