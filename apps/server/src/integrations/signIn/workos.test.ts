import { describe, expect, it, vi } from "vitest";
import { createWorkosProvider } from "./workos.ts";

const keys = { apiKey: "sk_test_secret", clientId: "client_123" };

/** An answer shaped as WorkOS documents it, less what isn't read. */
const account = (extra: Record<string, unknown> = {}) => ({
  user: { object: "user", id: "user_1", email: "Owner@Example.com", email_verified: true },
  access_token: "eyJ",
  refresh_token: "r",
  ...extra,
});

function answering(status: number, body: unknown) {
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(body, { status })));
  return { fetchImpl, provider: createWorkosProvider(keys, fetchImpl) };
}
const exchange = {
  code: "the-code",
  codeVerifier: "the-verifier",
  nonce: "n",
  startedAt: Date.now(),
  redirectUrl: "https://board.example.com/auth/callback",
};

describe("WorkOS AuthKit", () => {
  it("sends the browser to AuthKit's own page with PKCE, asking for the passkey each time", () => {
    const { provider } = answering(200, {});
    const url = new URL(
      provider.authorizationUrl({
        state: "the-state",
        codeChallenge: "the-challenge",
        nonce: "the-nonce",
        redirectUrl: "https://board.example.com/auth/callback",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      provider: "authkit",
      client_id: "client_123",
      redirect_uri: "https://board.example.com/auth/callback",
      state: "the-state",
      code_challenge: "the-challenge",
      code_challenge_method: "S256",
      max_age: "0",
    });
    expect(url.href).not.toContain(keys.apiKey);
  });

  it("trades the code for the account", async () => {
    const { provider, fetchImpl } = answering(200, account());
    expect(await provider.exchange(exchange)).toEqual({ email: "Owner@Example.com", emailVerified: true });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.workos.com/user_management/authenticate");
    expect(JSON.parse(init!.body as string)).toEqual({
      grant_type: "authorization_code",
      client_id: "client_123",
      client_secret: "sk_test_secret",
      code: "the-code",
      code_verifier: "the-verifier",
    });
  });

  it("fails with WorkOS's reason and nothing about the account", async () => {
    const { provider } = answering(400, { error: "invalid_grant", error_description: "owner@example.com is …" });
    await expect(provider.exchange(exchange)).rejects.toThrow(/^WorkOS answered 400 \(invalid_grant\)$/);
    const coded = answering(403, { code: "email_verification_required", email: "owner@example.com" });
    await expect(coded.provider.exchange(exchange)).rejects.toThrow("(email_verification_required)");
    await expect(answering(500, "oops").provider.exchange(exchange)).rejects.toThrow("(no reason given)");
  });

  it("refuses an answer without an account, and someone signed in as the owner from WorkOS's dashboard", async () => {
    await expect(answering(200, {}).provider.exchange(exchange)).rejects.toThrow(/without an account/);
    const impersonated = answering(200, account({ impersonator: { email: "admin@example.com", reason: "support" } }));
    await expect(impersonated.provider.exchange(exchange)).rejects.toThrow(/someone else/);
  });
});
