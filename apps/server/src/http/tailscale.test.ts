import { AUTHORIZE_PATH, CONNECT_CONFIRM_PATH, SESSION_PATH, SIGN_IN_PAGE_PATH, SIGN_IN_PATH } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeQuery, testMetadata } from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { testBrowser } from "../test/signIn.ts";
import type { SignInConfig } from "../signInConfig.ts";

// Signing in behind `tailscale serve` (docs/features/cortex.md#tailscale): the login it names is the owner, or nobody.

const HOST = "engine.tail1234.ts.net";
const ORIGIN = `https://${HOST}`;
const OWNER = "alex@github";

const TAILSCALE_SIGN_IN: SignInConfig = {
  provider: { kind: "tailscale" },
  ownerEmail: OWNER,
  origin: ORIGIN,
  cookieSecret: "a cookie secret that only tests use",
};

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** What `tailscale serve` sets on a request from a tailnet device signed in as `login`. */
const serve = (login?: string): Record<string, string> => ({
  "x-forwarded-for": "100.101.102.103",
  "x-forwarded-proto": "https",
  "x-forwarded-host": HOST,
  ...(login === undefined ? {} : { "tailscale-user-login": login, "tailscale-user-name": "Alex" }),
});

const tailnet = () =>
  createTestHarness({
    role: "cortex",
    proxy: "tailscale",
    signIn: TAILSCALE_SIGN_IN,
    readClientMetadata: testMetadata,
  });

/**
 * A browser on a tailnet device, signed in to Tailscale as `login`, reaching the server through `tailscale serve`, which
 * connects to the server's own socket (integrations/signIn/serveSocket.ts): the connection has no address.
 */
const deviceAs = (h: ReturnType<typeof tailnet>, login?: string) =>
  testBrowser(h, { origin: ORIGIN, headers: serve(login), throughServe: true });

describe("signing in with Tailscale", () => {
  it("says who Tailscale names, and signs the owner's login in with one click", async () => {
    const h = tailnet();
    // As the admin console writes it: the server compares without case.
    const browser = deviceAs(h, "Alex@GitHub");
    const asked = await browser.request(`${SIGN_IN_PAGE_PATH}?returnTo=%2F%3Ftask%3D42`);
    expect(asked.status).toBe(200);
    const page = await asked.text();
    expect(page).toContain("Sign in as Alex@GitHub");
    expect(page).toContain(`${SIGN_IN_PATH}?returnTo=%2F%3Ftask%3D42`);

    const started = await browser.request(`${SIGN_IN_PATH}?returnTo=%2F%3Ftask%3D42`);
    expect(started.status).toBe(302);
    // Through the callback, as a provider's redirect comes back: one request sets out, the next finishes.
    const back = started.headers.get("location")!;
    expect(back).toMatch(/^\/auth\/callback\?state=/);
    const signedIn = await browser.request(back);
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}/?task=42`);
    const session = await (await browser.request(SESSION_PATH)).json();
    expect(session).toMatchObject({ owner: true, signIn: "tailscale", device: { kind: "browser" } });
    expect((await browser.request("/api/board")).status).toBe(200);
  });

  it("refuses another login, naming it, so its holder knows which account this device uses", async () => {
    const h = tailnet();
    const browser = deviceAs(h, "guest@example.com");
    for (const path of [SIGN_IN_PAGE_PATH, SIGN_IN_PATH]) {
      const res = await browser.request(path);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("guest@example.com");
      expect(text).not.toContain(OWNER);
    }
    expect(browser.cookies.size).toBe(0);
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toEqual([]);
  });

  it("asks again on the way back: a link to the callback signs nobody else in", async () => {
    const h = tailnet();
    const started = await deviceAs(h, OWNER).request(SIGN_IN_PATH);
    const back = started.headers.get("location")!;
    // Another browser, with no signing-in cookie of its own.
    expect((await deviceAs(h, OWNER).request(back)).status).toBe(400);
    // The same browser, now as someone else on the tailnet.
    const browser = deviceAs(h, OWNER);
    const again = await browser.request(SIGN_IN_PATH);
    const asGuest = deviceAs(h, "guest@example.com");
    for (const [name, value] of browser.cookies) asGuest.cookies.set(name, value);
    expect((await asGuest.request(again.headers.get("location")!)).status).toBe(403);
  });

  it("lets nobody in that Tailscale names no login for: a tagged device or Funnel", async () => {
    const h = tailnet();
    const browser = deviceAs(h);
    const res = await browser.request(SIGN_IN_PATH);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("say who you are");
    expect(browser.cookies.size).toBe(0);
  });

  it("believes the login only from tailscale serve's socket: every header over loopback or the network is nobody (M2)", async () => {
    const h = tailnet();
    // Every header `serve` sets, from another computer, or from a program on this one over loopback.
    for (const peer of ["192.168.1.20", "127.0.0.1", "::ffff:127.0.0.1"]) {
      const forged = testBrowser(h, { origin: ORIGIN, headers: serve(OWNER), peer });
      for (const path of [SIGN_IN_PAGE_PATH, SIGN_IN_PATH]) expect((await forged.request(path)).status).toBe(403);
      expect(forged.cookies.size).toBe(0);
    }
    // Through the socket without serve's other headers: it isn't Tailscale's request.
    const bare = testBrowser(h, { origin: ORIGIN, headers: { "tailscale-user-login": OWNER }, throughServe: true });
    expect((await bare.request(SIGN_IN_PATH)).status).toBe(403);
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toEqual([]);
  });

  it("refuses a login header on a server Tailscale doesn't stand before", async () => {
    const workos = createTestHarness({ role: "cortex" });
    for (const header of ["tailscale-user-login", "Tailscale-User-Name", "tailscale-user-profile-pic"]) {
      const res = await workos.request("/api/board", { headers: { [header]: OWNER } });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Forbidden proxy");
    }
    const railway = createTestHarness({
      role: "cortex",
      bind: "public",
      proxy: "railway",
      signIn: { ...TAILSCALE_SIGN_IN, provider: { kind: "workos", apiKey: "k", clientId: "c" } },
    });
    const res = await railway.app.request(
      "/api/board",
      {
        headers: {
          host: HOST,
          "x-real-ip": "203.0.113.7",
          "x-forwarded-proto": "https",
          authorization: `Bearer ${railway.credential}`,
          "tailscale-user-login": OWNER,
        },
      },
      { incoming: { socket: { remoteAddress: "100.64.0.2" } } },
    );
    expect(res.status).toBe(403);
  });

  it("asks the owner on the confirm page before an app connects: Tailscale can't ask them to sign in again", async () => {
    const h = tailnet();
    const browser = deviceAs(h, OWNER);
    const signingIn = await browser.request(SIGN_IN_PATH);
    await browser.request(signingIn.headers.get("location")!);
    const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery({ resource: `${ORIGIN}/mcp` })}`);
    expect(started.status).toBe(302);
    const back = await browser.request(started.headers.get("location")!);
    expect(back.headers.get("location")).toBe(`${ORIGIN}${CONNECT_CONFIRM_PATH}`);
    const confirm = await browser.request(CONNECT_CONFIRM_PATH);
    expect(confirm.status).toBe(200);
    expect(await confirm.text()).toContain('name="decision" value="allow"');
    // Nothing is connected until the owner says so there, and no other browser was signed in.
    expect(h.services.devices.list().filter((d) => d.kind !== "client")).toEqual([
      expect.objectContaining({ kind: "browser", canManage: true }),
    ]);
  });
});
