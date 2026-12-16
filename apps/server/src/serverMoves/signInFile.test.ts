import { brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { loadProxy, loadSignIn } from "../signInConfig.ts";
import { signInEnv, type StoredSignIn } from "./signInFile.ts";

const cookieSecret = "a-secret-that-only-this-test-uses";

describe("the sign-in a moved Cortex starts with", () => {
  it.each<[string, StoredSignIn]>([
    [
      "passkey",
      {
        kind: "passkey",
        publicUrl: "https://board.example.com",
        cookieSecret,
        ownerEmail: "",
        oidc: null,
        workos: null,
      },
    ],
    [
      "oidc",
      {
        kind: "oidc",
        publicUrl: "https://board.example.com",
        cookieSecret,
        ownerEmail: "owner@example.com",
        oidc: { issuer: "https://id.example.com", clientId: "board", clientSecret: "s" },
        workos: null,
      },
    ],
    [
      "workos",
      {
        kind: "workos",
        publicUrl: "https://board.example.com",
        cookieSecret,
        ownerEmail: "owner@example.com",
        oidc: null,
        workos: { apiKey: "sk_test", clientId: "client_test" },
      },
    ],
  ])("trusts the https proxy before a %s address that isn't on the tailnet", (_, signIn) => {
    const env = signInEnv(signIn);
    expect(env).toMatchObject({ [brandEnv("PROXY")]: "caddy", [brandEnv("BIND")]: "loopback" });
    // And the server starts on it: requests through the proxy carry its headers, which it believes.
    expect(loadProxy(env)).toBe("caddy");
    expect(() => loadSignIn(env, { bind: "loopback", proxy: "caddy" })).not.toThrow();
  });

  it("trusts tailscale serve at a tailnet address", () => {
    const env = signInEnv({
      kind: "passkey",
      publicUrl: "https://engine.tail1234.ts.net",
      cookieSecret,
      ownerEmail: "",
      oidc: null,
      workos: null,
    });
    expect(env).toMatchObject({ [brandEnv("PROXY")]: "tailscale", [brandEnv("BIND")]: "loopback" });
  });

  it("names no proxy for local", () => {
    const env = signInEnv({ kind: "local", publicUrl: "", cookieSecret, ownerEmail: "", oidc: null, workos: null });
    expect(env[brandEnv("PROXY")]).toBeUndefined();
  });
});
