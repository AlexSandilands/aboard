import {
  AUTHORIZATION_SERVER_PATH,
  AUTHORIZE_PATH,
  CONNECT_CONFIRM_PATH,
  PROTECTED_RESOURCE_PATH,
  REGISTER_PATH,
  type DeviceList,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientRefused } from "../integrations/signIn/clientMetadata.ts";
import {
  ACCESS_KEY_MS,
  FRESH_CLIENT_MS,
  IDLE_CLIENT_MS,
  MAX_CLIENTS,
  RETRY_GRACE_MS,
  TooManyClientsError,
} from "../services/access/connectorAccess.ts";
import {
  APP_CALLBACK,
  APP_CLIENT_ID,
  TEST_ORIGIN,
  VERIFIER,
  authorizeInBrowser,
  authorizeQuery,
  challengeOf,
  connectApp,
  testMetadata,
  tokenRequest,
} from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { managingBrowser, signInBrowser, testBrowser } from "../test/signIn.ts";

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const cortex = () => createTestHarness({ role: "cortex", readClientMetadata: testMetadata });
type Harness = ReturnType<typeof cortex>;

/** A call to `/mcp` with `token`, as the app makes it. */
const mcp = (h: Harness, token: string | null, path = "/mcp") =>
  h.app.request(path, {
    method: "POST",
    headers: {
      host: "127.0.0.1:4317",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });

const get = (h: Harness, path: string) => h.app.request(path, { headers: { host: "127.0.0.1:4317" } });

/** The code the app was sent back with, or the error. */
const answerOf = (location: string | null) => {
  const url = new URL(location!);
  return {
    to: `${url.origin}${url.pathname}`,
    code: url.searchParams.get("code"),
    error: url.searchParams.get("error"),
    state: url.searchParams.get("state"),
    iss: url.searchParams.get("iss"),
  };
};

describe("how an app finds out to connect", () => {
  it("is told where the metadata is when it calls /mcp without a key", async () => {
    const h = cortex();
    const res = await mcp(h, null);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${TEST_ORIGIN}${PROTECTED_RESOURCE_PATH}/mcp"`,
    );
    const wrong = await mcp(h, "nobody.wrong");
    expect(wrong.headers.get("www-authenticate")).toContain('error="invalid_token"');
    // Anything else says only Bearer.
    expect((await get(h, "/api/board")).headers.get("www-authenticate")).toBe("Bearer");
  });

  it("serves the resource's metadata for the address the user typed, and the server's", async () => {
    const h = cortex();
    const resource = await (await get(h, `${PROTECTED_RESOURCE_PATH}/mcp`)).json();
    expect(resource).toMatchObject({ resource: `${TEST_ORIGIN}/mcp`, authorization_servers: [TEST_ORIGIN] });
    const board = await (await get(h, `${PROTECTED_RESOURCE_PATH}/b/k3f9x2ab/mcp`)).json();
    expect(board).toMatchObject({ resource: `${TEST_ORIGIN}/b/k3f9x2ab/mcp` });
    expect((await get(h, `${PROTECTED_RESOURCE_PATH}/api/board`)).status).toBe(401);

    const server = await (await get(h, AUTHORIZATION_SERVER_PATH)).json();
    expect(server).toMatchObject({
      issuer: TEST_ORIGIN,
      authorization_endpoint: `${TEST_ORIGIN}${AUTHORIZE_PATH}`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // An app asks for every scope it is offered, and there are none to ask for.
    expect(server).not.toHaveProperty("scopes_supported");
  });

  it("has none of it on a runner, which has no sign-in", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await get(h, AUTHORIZATION_SERVER_PATH)).status).toBe(404);
  });
});

describe("connecting an app", () => {
  it("says on the confirm page that a board's address reaches that board alone", async () => {
    const { confirmHtml } = await authorizeInBrowser(cortex(), { resource: `${TEST_ORIGIN}/b/k3f9x2ab/mcp` });
    expect(confirmHtml).toContain("read and change the board at /b/k3f9x2ab");
    expect(confirmHtml).not.toContain("every board");
  });

  it("signs the owner in, asks, and gives the app a connection of its own on the Sign-in & devices page", async () => {
    const h = cortex();
    const { location, confirmHtml } = await authorizeInBrowser(h);
    expect(confirmHtml).toContain("Test App");
    expect(confirmHtml).toContain("not checked");
    expect(confirmHtml).toContain("app.example.com");
    expect(confirmHtml).toContain("every board");
    expect(confirmHtml).toContain("coding agent");
    const answer = answerOf(location);
    expect(answer).toMatchObject({ to: APP_CALLBACK, state: "app-state", iss: TEST_ORIGIN, error: null });
    // Signing in to connect makes no browser device: there is only the one that was signed in to Cortex.
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toHaveLength(1);
    expect(h.services.devices.list().filter((d) => d.kind === "connector")).toEqual([]);

    const res = await tokenRequest(h, {
      grant_type: "authorization_code",
      code: answer.code!,
      redirect_uri: APP_CALLBACK,
      client_id: APP_CLIENT_ID,
      code_verifier: VERIFIER,
      resource: `${TEST_ORIGIN}/mcp`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tokens = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(tokens.expires_in).toBe(ACCESS_KEY_MS / 1000);
    const device = h.services.devices.list().find((d) => d.kind === "connector");
    expect(device).toMatchObject({ name: "Test App", expiresAt: null });

    expect((await mcp(h, tokens.access_token)).status).toBe(200);
    // The refresh token is no key, and the key opens /mcp only.
    expect((await mcp(h, tokens.refresh_token)).status).toBe(401);
    const api = await h.app.request("/api/board", {
      headers: { host: "127.0.0.1:4317", authorization: `Bearer ${tokens.access_token}` },
    });
    expect(api.status).toBe(403);
  });

  it("stores no code, key or token, only their hashes", async () => {
    const h = cortex();
    const tokens = await connectApp(h);
    const dump = JSON.stringify([
      h.db.prepare("SELECT * FROM connector_tokens").all(),
      h.db.prepare("SELECT * FROM oauth_codes").all(),
    ]);
    for (const secret of [tokens.access_token, tokens.refresh_token]) {
      expect(dump).not.toContain(secret.split(".")[1]);
    }
  });

  it("lasts past the 10 minutes an unused credential has", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = cortex();
    const tokens = await connectApp(h);
    vi.setSystemTime(Date.now() + 30 * 60 * 1000);
    const renewed = await tokenRequest(h, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: APP_CLIENT_ID,
    });
    expect(renewed.status).toBe(200);
  });

  it("works for an app that registered itself, at a desktop app's loopback port", async () => {
    const h = cortex();
    const registered = await h.app.request(REGISTER_PATH, {
      method: "POST",
      headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Desk\u0007top  App",
        redirect_uris: ["http://127.0.0.1/callback"],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as {
      client_id: string;
      client_name: string;
      token_endpoint_auth_method: string;
    };
    expect(client).toMatchObject({ client_name: "Desk top App", token_endpoint_auth_method: "none" });
    await connectApp(h, { clientId: client.client_id, redirectUri: "http://127.0.0.1:53682/callback" });
    expect(h.services.devices.list().find((d) => d.kind === "connector")?.name).toBe("Desk top App");
  });

  it("goes back to the app without a code when the owner cancels", async () => {
    const h = cortex();
    const { location } = await authorizeInBrowser(h, {}, { decision: "cancel" });
    expect(answerOf(location)).toMatchObject({ error: "access_denied", code: null, iss: TEST_ORIGIN });
    expect(h.services.devices.list().filter((d) => d.kind === "connector")).toEqual([]);
  });
});

describe("what is refused", () => {
  it("someone other than the owner", async () => {
    const h = cortex();
    const { response } = await authorizeInBrowser(h, {}, { account: "stranger" });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Not the owner");
  });

  it("a callback the app didn't register, on a page and never to that address", async () => {
    const h = cortex();
    const { response } = await authorizeInBrowser(h, { redirectUri: "https://evil.example.com/callback" });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    // A loopback port may differ, a path may not, and an https port may not either.
    const other = await authorizeInBrowser(h, { redirectUri: "https://app.example.com:8443/callback" });
    expect(other.response.status).toBe(400);
  });

  it("an app whose document can't be used, or isn't registered", async () => {
    const h = createTestHarness({
      role: "cortex",
      readClientMetadata: () => Promise.reject(new ClientRefused("Its client_id resolves to a private network.")),
    });
    const { response } = await authorizeInBrowser(h);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("private network");
    const unknown = await authorizeInBrowser(cortex(), { clientId: "never-registered" });
    expect(unknown.response.status).toBe(400);
  });

  it("no PKCE, or another resource, back at the app", async () => {
    const h = cortex();
    const plain = await authorizeInBrowser(h, { challenge: "too-short" });
    expect(answerOf(plain.response.headers.get("location"))).toMatchObject({
      error: "invalid_request",
      iss: TEST_ORIGIN,
    });
    const elsewhere = await authorizeInBrowser(h, { resource: "https://other.example.com/mcp" });
    expect(answerOf(elsewhere.response.headers.get("location")).error).toBe("invalid_target");
  });

  it("a wrong verifier, a code used twice, an old code and a code for another resource", async () => {
    const h = cortex();
    const codeOf = async () => answerOf((await authorizeInBrowser(h)).location).code!;
    const trade = (code: string, extra: Record<string, string> = {}) =>
      tokenRequest(h, {
        grant_type: "authorization_code",
        code,
        redirect_uri: APP_CALLBACK,
        client_id: APP_CLIENT_ID,
        code_verifier: VERIFIER,
        ...extra,
      });

    const wrong = await trade(await codeOf(), { code_verifier: `${VERIFIER}-not-it` });
    expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });
    expect((await trade(await codeOf(), { resource: "https://other.example.com/mcp" })).status).toBe(400);
    expect((await trade(await codeOf(), { redirect_uri: "https://app.example.com/other" })).status).toBe(400);

    // Used twice: the second fails, and the connection the first made ends.
    const code = await codeOf();
    const first = (await (await trade(code)).json()) as { access_token: string };
    expect((await mcp(h, first.access_token)).status).toBe(200);
    expect(await (await trade(code)).json()).toMatchObject({ error: "invalid_grant" });
    expect((await mcp(h, first.access_token)).status).toBe(401);

    vi.useFakeTimers({ toFake: ["Date"] });
    const late = await codeOf();
    vi.setSystemTime(Date.now() + 3 * 60 * 1000);
    expect(await (await trade(late)).json()).toMatchObject({ error: "invalid_grant" });
  });

  it("a confirm page posted from elsewhere, or without signing in", async () => {
    const h = cortex();
    const owner = await signInBrowser(h);
    // Signed in to the board, but this browser hasn't been through an app's sign-in.
    expect((await owner.request(CONNECT_CONFIRM_PATH)).status).toBe(400);
    const posted = await owner.request(CONNECT_CONFIRM_PATH, {
      method: "POST",
      origin: "https://evil.example.com",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "nonce=x&decision=allow",
    });
    expect(posted.status).toBe(403);
  });

  it("a copy of the connecting cookie: it gives one answer, and none after ten minutes (U-G2)", async () => {
    const h = cortex();
    vi.useFakeTimers({ toFake: ["Date"] });
    /** An app's connection, signed in for and at the confirm page; `answer` posts it with the cookies `cookies` has. */
    const atConfirm = async () => {
      const browser = await managingBrowser(h);
      const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery()}`);
      const standIn = new URL(started.headers.get("location")!, TEST_ORIGIN);
      const code = `owner.${standIn.searchParams.get("code_challenge")}`;
      await browser.request(
        `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
      );
      const html = await (await browser.request(CONNECT_CONFIRM_PATH)).text();
      const nonce = /name="nonce" value="([^"]+)"/.exec(html)![1]!;
      const copy = new Map(browser.cookies);
      const form = new URLSearchParams({ nonce, decision: "allow" }).toString();
      const post = (body: string | ReadableStream<Uint8Array>) => {
        const to = testBrowser(h);
        for (const [name, value] of copy) to.cookies.set(name, value);
        return to.request(CONNECT_CONFIRM_PATH, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
          ...({ duplex: "half" } as RequestInit),
        });
      };
      const answer = () => post(form);
      /** Posts it with the form held back until `send`, as a slow connection would. */
      const slowly = () => {
        let send = () => {};
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            send = () => {
              controller.enqueue(new TextEncoder().encode(form));
              controller.close();
            };
          },
        });
        return { answered: post(body), send: () => send() };
      };
      return { answer, slowly };
    };

    const used = await atConfirm();
    expect(answerOf((await used.answer()).headers.get("location")).code).not.toBeNull();
    // The cookie as it was before that answer, brought back.
    expect((await used.answer()).status).toBe(400);

    const late = await atConfirm();
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    expect((await late.answer()).status).toBe(400);

    // One answer held back before the ten minutes are up, another given, then the first finishes after them (R5).
    const pending = await atConfirm();
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 - 1000);
    const slow = pending.slowly();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answerOf((await pending.answer()).headers.get("location")).code).not.toBeNull();
    vi.setSystemTime(Date.now() + 2000);
    slow.send();
    expect((await slow.answered).status).toBe(400);
  });

  it("a connecting cookie from before the server started again gives no answer (R5)", async () => {
    const h = cortex();
    const browser = await managingBrowser(h);
    const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery()}`);
    const standIn = new URL(started.headers.get("location")!, TEST_ORIGIN);
    const code = `owner.${standIn.searchParams.get("code_challenge")}`;
    await browser.request(
      `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
    );
    const html = await (await browser.request(CONNECT_CONFIRM_PATH)).text();
    const nonce = /name="nonce" value="([^"]+)"/.exec(html)![1]!;
    // The same server, with its cookie secret, as a new process: what it remembered of answers given is gone.
    vi.resetModules();
    const { createTestHarness: freshHarness } = await import("../test/harness.ts");
    const { signInBrowser: freshSignIn } = await import("../test/signIn.ts");
    const again = freshHarness({ role: "cortex", readClientMetadata: testMetadata });
    const after = await freshSignIn(again);
    for (const [name, value] of browser.cookies) if (name.endsWith("-connecting")) after.cookies.set(name, value);
    const res = await after.request(CONNECT_CONFIRM_PATH, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ nonce, decision: "allow" }).toString(),
    });
    expect(res.status).toBe(400);
  }, 30_000);

  it("keeps the confirm page out of frames, and lets its forms lead only to the app", async () => {
    const { confirmCsp } = await authorizeInBrowser(cortex());
    expect(confirmCsp).toContain("frame-ancestors 'none'");
    expect(confirmCsp).toContain("form-action 'self' https://app.example.com;");
  });
});

describe("renewing", () => {
  const renew = (h: Harness, refreshToken: string) =>
    tokenRequest(h, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: APP_CLIENT_ID });

  it("replaces the refresh token, and a retry soon after still works", async () => {
    const h = cortex();
    const tokens = await connectApp(h);
    const once = (await (await renew(h, tokens.refresh_token)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(once.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(h, once.access_token)).status).toBe(200);
    // The answer was lost, or two renewals ran at once: the old one still renews, and both new ones work.
    const again = (await (await renew(h, tokens.refresh_token)).json()) as { refresh_token: string };
    expect((await renew(h, once.refresh_token)).status).toBe(200);
    expect((await renew(h, again.refresh_token)).status).toBe(200);
  });

  it("ends the connection when a replaced refresh token turns up later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = cortex();
    const tokens = await connectApp(h);
    const next = (await (await renew(h, tokens.refresh_token)).json()) as { refresh_token: string };
    vi.setSystemTime(Date.now() + RETRY_GRACE_MS + 1000);
    expect(await (await renew(h, tokens.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect(await (await renew(h, next.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect(h.services.devices.list().filter((d) => d.kind === "connector")).toEqual([]);
  });

  it("lets an access key lapse after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = cortex();
    const tokens = await connectApp(h);
    vi.setSystemTime(Date.now() + ACCESS_KEY_MS + 1000);
    expect((await mcp(h, tokens.access_token)).status).toBe(401);
  });

  it("ends at once when the owner revokes it on the Sign-in & devices page", async () => {
    const h = cortex();
    const tokens = await connectApp(h);
    const owner = await managingBrowser(h);
    const listed = (await (await owner.request("/api/devices")).json()) as DeviceList;
    expect(listed.devices.find((d) => d.kind === "connector")).toMatchObject({
      name: "Test App",
      app: { returnsTo: "app.example.com" },
    });
    expect(listed.devices.find((d) => d.kind === "browser")?.app).toBeNull();
    const device = h.services.devices.list().find((d) => d.kind === "connector");
    expect((await owner.request(`/api/devices/${device!.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await mcp(h, tokens.access_token)).status).toBe(401);
    expect(await (await renew(h, tokens.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect(h.db.prepare("SELECT count(*) AS n FROM connector_tokens").get()).toEqual({ n: 0 });
  });

  it("opens only the address the key was issued for", async () => {
    const h = cortex();
    const tokens = await connectApp(h, { resource: `${TEST_ORIGIN}/b/k3f9x2ab/mcp` });
    expect((await mcp(h, tokens.access_token)).status).toBe(403);
  });

  it("refuses a refresh token given to another app", async () => {
    const h = cortex();
    const tokens = await connectApp(h);
    const res = await tokenRequest(h, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "someone-else",
    });
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });
});

describe("limits", () => {
  it("refuses an address after too many failed tries, and says nothing of keys in the log", async () => {
    const h = cortex();
    const warn = vi.mocked(console.warn);
    for (let i = 0; i < 10; i++) {
      await tokenRequest(h, {
        grant_type: "authorization_code",
        code: `guess-${i}`,
        redirect_uri: APP_CALLBACK,
        client_id: APP_CLIENT_ID,
        code_verifier: VERIFIER,
      });
    }
    const refused = await tokenRequest(h, {
      grant_type: "refresh_token",
      refresh_token: "x.y",
      client_id: APP_CLIENT_ID,
    });
    expect(refused.status).toBe(429);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("guess-");
  });

  it("keeps few registrations", async () => {
    const h = cortex();
    const register = () =>
      h.app.request(REGISTER_PATH, {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://app.example.com/cb"] }),
      });
    // One address gets ten a minute.
    const answers = [];
    for (let i = 0; i < 11; i++) answers.push((await register()).status);
    expect(answers.slice(0, 10).every((status) => status === 201)).toBe(true);
    expect(answers[10]).toBe(429);
    // Counted apart: the owner's app at the same address still connects and gets its keys.
    const tokens = await connectApp(h);
    expect(tokens.access_token).toBeTruthy();
  });

  it("fetches few metadata documents for one address, even when every one can be read", async () => {
    const reads: string[] = [];
    const h = createTestHarness({
      role: "cortex",
      readClientMetadata: (clientId) => {
        reads.push(clientId);
        return testMetadata(APP_CLIENT_ID).then((metadata) => ({ ...metadata, clientId }));
      },
    });
    // The owner's app connects first, which reads its document once.
    const tokens = await connectApp(h);
    const authorize = (i: number) =>
      get(h, `${AUTHORIZE_PATH}?${authorizeQuery({ clientId: `https://app-${i}.example.com/client.json` })}`);
    const answers = [];
    for (let i = 0; i < 10; i++) answers.push((await authorize(i)).status);
    expect(answers.slice(0, 9).every((status) => status === 302)).toBe(true);
    expect(answers[9]).toBe(429);
    expect(reads).toHaveLength(10);
    // Counted apart from wrong codes and tokens: the same address renews and registers as before.
    const renewed = await tokenRequest(h, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: APP_CLIENT_ID,
    });
    expect(renewed.status).toBe(200);
    const registered = await h.app.request(REGISTER_PATH, {
      method: "POST",
      headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://app.example.com/cb"] }),
    });
    expect(registered.status).toBe(201);
  });

  it("makes room from the registrations idle longest, and never drops a live connection's", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
    const h = cortex();
    const access = h.services.connectorAccess;
    const app = { name: "Owner's app", redirectUris: ["https://app.example.com/cb"] };
    // The owner's app registers, is allowed and connects.
    const owners = access.register(app);
    const code = access.issueCode({
      clientId: owners.id,
      clientName: owners.name,
      redirectUri: app.redirectUris[0]!,
      codeChallenge: challengeOf(VERIFIER),
      resource: `${TEST_ORIGIN}/mcp`,
    });
    access.exchange({
      code,
      clientId: owners.id,
      redirectUri: app.redirectUris[0]!,
      codeVerifier: VERIFIER,
      resource: `${TEST_ORIGIN}/mcp`,
    });
    // Strangers fill every other place.
    const strangers = Array.from({ length: MAX_CLIENTS - 1 }, (_, i) =>
      access.register({ name: `stranger ${i}`, redirectUris: ["https://evil.example.com/cb"] }),
    );
    // All new: an app that registers now has to wait a few minutes.
    expect(() => access.register(app)).toThrow(TooManyClientsError);

    // Then the stranger's oldest makes room, and the owner's connected app keeps its own.
    vi.setSystemTime(new Date(Date.now() + FRESH_CLIENT_MS + 1000));
    const next = access.register(app);
    expect(access.registered(next.id)).not.toBeNull();
    expect(access.registered(strangers[0]!.id)).toBeNull();
    expect(access.registered(strangers[1]!.id)).not.toBeNull();

    // A day on, every registration nobody connected with is gone; the live connection's stays.
    vi.setSystemTime(new Date(Date.now() + IDLE_CLIENT_MS + 1000));
    access.register(app);
    expect(strangers.filter((s) => access.registered(s.id))).toEqual([]);
    expect(access.registered(owners.id)).not.toBeNull();
  });

  it("refuses a callback that would run something or go to another computer in plain http", async () => {
    for (const uri of ["javascript:alert(1)", "http://app.example.com/cb", "https://app.example.com/cb#x"]) {
      const res = await cortex().app.request(REGISTER_PATH, {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [uri] }),
      });
      expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
  });
});
