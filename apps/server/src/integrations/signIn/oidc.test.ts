import { SIGN_IN_PATH } from "@repo/contracts";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { testBrowser } from "../../test/signIn.ts";
import type { SignInConfig } from "../../signInConfig.ts";
import { createOidcProvider } from "./oidc.ts";

// OpenID Connect against a fake issuer: its discovery document, keys and token endpoint, answered by a fetch of the
// test's own, with ID tokens signed by a key it made.

const ISSUER = "https://auth.example.com/application/o/board/";
const CLIENT = { clientId: "the-client", clientSecret: "the secret" };
const ORIGIN = "http://127.0.0.1:4317";

let otherKey: CryptoKey;
let jwks: { keys: object[] };
beforeAll(async () => {
  ({ privateKey: otherKey } = await generateKeyPair("ES256"));
});

const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** A fake issuer whose token endpoint answers with an ID token made of `claims` and signed by `signWith`. */
async function issuer({ claims = {}, signWith }: { claims?: JWTPayload; signWith?: CryptoKey } = {}) {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const published = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  jwks = { keys: [published] };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let nonce = "";
  const now = Math.floor(Date.now() / 1000);
  // Claims as a provider sets them, `claims` over them: the test's own iss, aud or exp included.
  const idToken = () =>
    new SignJWT({
      iss: ISSUER,
      aud: CLIENT.clientId,
      sub: "user-1",
      iat: now,
      exp: now + 300,
      email: "Owner@Example.com",
      email_verified: true,
      nonce,
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .sign(signWith ?? pair.privateKey);
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    calls.push({ url, ...(init ? { init } : {}) });
    if (url === "https://auth.example.com/application/o/board/.well-known/openid-configuration") {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        jwks_uri: "https://auth.example.com/jwks",
      });
    }
    if (url === "https://auth.example.com/jwks") return Response.json(jwks);
    if (url === "https://auth.example.com/token") return Response.json({ id_token: await idToken() });
    return new Response("not found", { status: 404 });
  });
  const provider = createOidcProvider({ issuer: ISSUER, ...CLIENT }, fetchImpl);
  return { provider, calls, setNonce: (value: string) => void (nonce = value) };
}

const exchange = {
  code: "the-code",
  codeVerifier: "the-verifier",
  nonce: "the-nonce",
  startedAt: Date.now(),
  redirectUrl: `${ORIGIN}/auth/callback`,
};

describe("OpenID Connect", () => {
  it("sends the browser to the provider with PKCE and a nonce, asking it to sign in again", async () => {
    const { provider } = await issuer();
    const url = new URL(
      await provider.authorizationUrl({
        state: "the-state",
        codeChallenge: "the-challenge",
        nonce: "the-nonce",
        redirectUrl: exchange.redirectUrl,
      }),
    );
    expect(url.origin + url.pathname).toBe("https://auth.example.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "the-client",
      redirect_uri: exchange.redirectUrl,
      scope: "openid email",
      state: "the-state",
      nonce: "the-nonce",
      code_challenge: "the-challenge",
      code_challenge_method: "S256",
      max_age: "0",
    });
    expect(url.href).not.toContain("secret");
  });

  it("trades the code with the verifier and its secret, and reads the verified address from a good ID token", async () => {
    const { provider, calls, setNonce } = await issuer();
    setNonce("the-nonce");
    expect(await provider.exchange(exchange)).toEqual({ email: "Owner@Example.com", emailVerified: true });
    const token = calls.find((call) => call.url.endsWith("/token"))!;
    const body = new URLSearchParams(token.init!.body as URLSearchParams);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: exchange.redirectUrl,
      code_verifier: "the-verifier",
      client_id: "the-client",
    });
    const headers = token.init!.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${Buffer.from("the-client:the%20secret").toString("base64")}`);
  });

  it("refuses an ID token that isn't for this app or this sign-in, or isn't the provider's", async () => {
    const cases: Array<[string, Parameters<typeof issuer>[0]]> = [
      ["wrong audience", { claims: { aud: "another-app" } }],
      ["another issuer", { claims: { iss: "https://evil.example.com/" } }],
      ["expired", { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }],
      ["another sign-in's", { claims: { nonce: "someone-elses" } }],
      ["given to another app", { claims: { aud: ["the-client", "another-app"], azp: "another-app" } }],
    ];
    for (const [, options] of cases) {
      const { provider, setNonce } = await issuer(options);
      setNonce("the-nonce");
      await expect(provider.exchange(exchange)).rejects.toThrow(/ID token/);
    }
  });

  it("refuses a token signed with a key the provider doesn't publish", async () => {
    const { provider, setNonce } = await issuer({ signWith: otherKey });
    setNonce("the-nonce");
    await expect(provider.exchange(exchange)).rejects.toThrow(
      /didn't verify \(ERR_JWS_SIGNATURE_VERIFICATION_FAILED\)/,
    );
  });

  it("says an address that isn't verified isn't, and asks for the email scope when there is none", async () => {
    const unverified = await issuer({ claims: { email_verified: false } });
    unverified.setNonce("the-nonce");
    expect(await unverified.provider.exchange(exchange)).toEqual({ email: "Owner@Example.com", emailVerified: false });
    const none = await issuer({ claims: { email: undefined } });
    none.setNonce("the-nonce");
    await expect(none.provider.exchange(exchange)).rejects.toThrow(/email scope/);
  });

  it("fails with the provider's error code and nothing else it said", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = urlOf(input);
      if (url.endsWith("openid-configuration")) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          jwks_uri: "https://auth.example.com/jwks",
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      return Response.json(
        { error: "invalid_grant", error_description: "owner@example.com's code expired" },
        { status: 400 },
      );
    });
    const provider = createOidcProvider({ issuer: ISSUER, ...CLIENT }, fetchImpl);
    await expect(provider.exchange(exchange)).rejects.toThrow(/^The provider answered 400 \(invalid_grant\)$/);
    // The secret goes in the body when that is all the provider takes.
    const body = new URLSearchParams(fetchImpl.mock.calls[1]![1]!.body as URLSearchParams);
    expect(body.get("client_secret")).toBe("the secret");
  });

  it("refuses a configuration that names another issuer, and asks again after one that failed", async () => {
    let answer: object | null = { issuer: "https://evil.example.com/" };
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      answer ? Response.json(answer) : new Response("down", { status: 503 }),
    );
    const provider = createOidcProvider({ issuer: ISSUER, ...CLIENT }, fetchImpl);
    const start = { state: "s", codeChallenge: "c", nonce: "n", redirectUrl: exchange.redirectUrl };
    await expect(provider.authorizationUrl(start)).rejects.toThrow(/configuration/);
    answer = null;
    await expect(provider.authorizationUrl(start)).rejects.toThrow(/503/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("signing in with OpenID Connect", () => {
  const OIDC_SIGN_IN: SignInConfig = {
    provider: { kind: "oidc", issuer: ISSUER, ...CLIENT },
    ownerEmail: "owner@example.com",
    origin: null,
    cookieSecret: "a cookie secret that only tests use",
  };

  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  /** Signs in through the fake issuer, whose ID token carries `claims`; returns the callback's answer. */
  async function signIn(claims: JWTPayload = {}) {
    const fake = await issuer({ claims });
    const h = createTestHarness({
      role: "cortex",
      signIn: OIDC_SIGN_IN,
      integrations: { signInProvider: fake.provider },
    });
    const browser = testBrowser(h);
    const started = await browser.request(SIGN_IN_PATH);
    const sentTo = new URL(started.headers.get("location")!);
    // The provider puts the nonce it was given in the ID token.
    fake.setNonce(sentTo.searchParams.get("nonce")!);
    const state = sentTo.searchParams.get("state")!;
    return { h, browser, res: await browser.request(`/auth/callback?state=${state}&code=the-code`) };
  }

  it("lets the owner in by their verified address", async () => {
    const { res, browser } = await signIn();
    expect(res.status).toBe(302);
    expect((await browser.request("/api/board")).status).toBe(200);
  });

  it("refuses another account, and the owner's address while it isn't verified", async () => {
    for (const claims of [{ email: "someone@example.com" }, { email_verified: false }]) {
      const { res, browser } = await signIn(claims);
      expect(res.status).toBe(403);
      expect(browser.cookies.size).toBe(0);
    }
  });

  it("refuses an ID token made for another sign-in", async () => {
    const { res } = await signIn({ nonce: "replayed" });
    expect(res.status).toBe(502);
  });

  it("refuses a provider that signed the owner in before this sign-in began instead of asking again", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await signIn({ auth_time: now - 3600 })).res.status).toBe(502);
    // A few minutes ago is still an earlier sign-in, not one made for this one.
    expect((await signIn({ auth_time: now - 180 })).res.status).toBe(502);
    // Signed in at the provider just now, as `max_age=0` asks (within the clock's tolerance).
    expect((await signIn({ auth_time: now - 30 })).res.status).toBe(302);
  });

  it("shows a page, not an error, when the provider can't be reached to start", async () => {
    const down = createOidcProvider({ issuer: ISSUER, ...CLIENT }, async () => {
      throw new TypeError("fetch failed");
    });
    const h = createTestHarness({ role: "cortex", signIn: OIDC_SIGN_IN, integrations: { signInProvider: down } });
    const res = await testBrowser(h).request(SIGN_IN_PATH);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("couldn&#39;t be reached");
  });
});
