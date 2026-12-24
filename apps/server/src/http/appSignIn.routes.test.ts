import { createHash, randomBytes } from "node:crypto";
import {
  APP_SIGN_IN_CODE_MS,
  APP_SIGN_IN_PATH,
  APP_SIGN_IN_TOKEN_PATH,
  AppSignInSession,
  BRAND,
  SESSION_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_OUT_PATH,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppSignInCodes } from "../services/access/appSignIn.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser, testBrowser } from "../test/signIn.ts";

// The desktop app signs in through the browser (ADR 0036): the owner's browser says yes, the app trades the code it is
// sent with its secret.

const cloud = () => createTestHarness({ role: "cortex" });

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** What the app makes before it opens the browser. */
function appRequest(port = 51_234) {
  const secret = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(secret).digest("base64url");
  const fields = { challenge, port: String(port), state, computer: "bridge" };
  return { secret, state, fields, link: `${APP_SIGN_IN_PATH}?${new URLSearchParams(fields).toString()}` };
}

type Browser = ReturnType<typeof testBrowser>;

/** The owner's browser answers the question; returns where it is sent. */
async function answer(browser: Browser, fields: Record<string, string>, decision = "allow"): Promise<URL> {
  const res = await browser.request(APP_SIGN_IN_PATH, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, decision }).toString(),
  });
  expect(res.status).toBe(303);
  return new URL(res.headers.get("location")!);
}

/** The app trades the code, as it does from outside any browser: no cookie and no Origin. */
async function trade(app: Browser, code: string, secret: string) {
  return app.request(APP_SIGN_IN_TOKEN_PATH, { method: "POST", json: { code, secret }, origin: null });
}

describe("signing the desktop app in through the browser", () => {
  it("asks the owner, then gives the app a browser session of its own named after the computer", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const { secret, state, fields, link } = appRequest();

    const question = await browser.request(link);
    expect(question.status).toBe(200);
    const text = await question.text();
    expect(text).toContain("Let the desktop app on this computer sign in?");
    expect(text).toContain(`${BRAND.name} app on bridge`);
    expect(question.headers.get("content-security-policy")).toContain("form-action 'self' http://127.0.0.1:*");

    const back = await answer(browser, fields);
    expect(back.origin).toBe("http://127.0.0.1:51234");
    expect(back.searchParams.get("state")).toBe(state);
    const code = back.searchParams.get("code")!;

    const app = testBrowser(h);
    const traded = await trade(app, code, secret);
    expect(traded.status).toBe(200);
    const session = AppSignInSession.parse(await traded.json());
    expect(session.cookie.name).toMatch(/^__Host-/);
    expect(session.device.name).toBe(`${BRAND.name} app on bridge`);

    // The app sets the cookie in its window, which then opens the board as the owner.
    app.cookies.set(session.cookie.name, session.cookie.value);
    const me = await (await app.request(SESSION_PATH)).json();
    expect(me).toMatchObject({ owner: true, device: { kind: "browser", name: `${BRAND.name} app on bridge` } });
    expect((await app.request("/api/board")).status).toBe(200);
    // The owner's browser keeps its own session.
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toHaveLength(2);
  });

  it("gives an app that can't manage Cortex, which says which machine's runner it is beside", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const { secret, fields } = appRequest();
    const runner = "0b8f1f4e-2d4c-4d6b-9a0e-1f2a3b4c5d6e";
    const code = (await answer(browser, { ...fields, runner })).searchParams.get("code")!;
    const { device } = AppSignInSession.parse(await (await trade(testBrowser(h), code, secret)).json());
    expect(h.services.devices.list().find((d) => d.id === device.id)?.canManage).toBe(false);
    expect(h.services.devices.appsOf()).toEqual(new Map([[device.id, runner]]));
    // Its word alone, which the page that asks carries along as text.
    const odd = await browser.request(
      `${APP_SIGN_IN_PATH}?${new URLSearchParams({ ...fields, runner: "<b>" }).toString()}`,
    );
    expect(await odd.text()).not.toContain("<b>");
  });

  it("gives the app no permission while no device has it: the browser that says yes may lack it too", async () => {
    const h = cloud();
    const manager = await signInBrowser(h);
    const other = await signInBrowser(h);
    await manager.request(SIGN_OUT_PATH, { method: "POST" });
    expect(h.services.devices.managed()).toBe(false);
    const { secret, fields } = appRequest();
    const code = (await answer(other, fields)).searchParams.get("code")!;
    expect((await trade(testBrowser(h), code, secret)).status).toBe(200);
    expect(h.services.devices.managed()).toBe(false);
    // Signing in with a browser still gives it, so nobody is locked out.
    await signInBrowser(h);
    expect(h.services.devices.managed()).toBe(true);
  });

  it("sends a browser that isn't signed in to sign in first, and back to the question", async () => {
    const h = cloud();
    const { link } = appRequest();
    const res = await testBrowser(h).request(link);
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe(SIGN_IN_PAGE_PATH);
    expect(to.searchParams.get("returnTo")).toBe(link);
    // And answering without a session gives nothing.
    const stranger = testBrowser(h);
    const refused = await stranger.request(APP_SIGN_IN_PATH, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...appRequest().fields, decision: "allow" }).toString(),
    });
    expect(refused.status).toBe(403);
  });

  it("tells the app when the owner says no", async () => {
    const browser = await signInBrowser(cloud());
    const { fields, state } = appRequest();
    const back = await answer(browser, fields, "cancel");
    expect(back.origin).toBe("http://127.0.0.1:51234");
    expect(Object.fromEntries(back.searchParams)).toEqual({ state, error: "cancelled" });
  });

  it("only ever answers to this computer, whatever the link says", async () => {
    const browser = await signInBrowser(cloud());
    for (const port of ["80", "0", "70000", "51234@evil.example", "51234/../x"]) {
      const { fields } = appRequest();
      const res = await browser.request(`${APP_SIGN_IN_PATH}?${new URLSearchParams({ ...fields, port }).toString()}`);
      expect(res.status).toBe(400);
    }
    const { fields } = appRequest();
    const res = await browser.request(
      `${APP_SIGN_IN_PATH}?${new URLSearchParams({ ...fields, host: "evil.example" }).toString()}`,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("evil.example");
    expect((await answer(browser, { ...fields, host: "evil.example" })).hostname).toBe("127.0.0.1");
  });

  it("gives a stolen code nothing without the app's secret, and spends it", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const { secret, fields } = appRequest();
    const code = (await answer(browser, fields)).searchParams.get("code")!;
    const thief = testBrowser(h);
    expect((await trade(thief, code, randomBytes(32).toString("base64url"))).status).toBe(400);
    // Spent by the wrong try: the app's own is refused too.
    expect((await trade(testBrowser(h), code, secret)).status).toBe(400);
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toHaveLength(1);
  });

  it("takes a code once", async () => {
    const h = cloud();
    const { secret, fields } = appRequest();
    const code = (await answer(await signInBrowser(h), fields)).searchParams.get("code")!;
    expect((await trade(testBrowser(h), code, secret)).status).toBe(200);
    expect((await trade(testBrowser(h), code, secret)).status).toBe(400);
  });

  it("lets a link someone else made sign in only the app that holds its secret", async () => {
    // Someone sends the owner a link of theirs: the code goes to the owner's computer, and the secret stays with them.
    const h = cloud();
    const theirs = appRequest(51_999);
    const sent = await answer(await signInBrowser(h), theirs.fields);
    expect(sent.origin).toBe("http://127.0.0.1:51999");
    // Without the code, which only the owner's computer saw, the secret opens nothing.
    expect((await trade(testBrowser(h), "a-guess", theirs.secret)).status).toBe(400);
  });

  it("refuses an address that keeps guessing", async () => {
    const h = cloud();
    const app = testBrowser(h);
    for (let i = 0; i < 10; i++) expect((await trade(app, `guess-${i}`, appRequest().secret)).status).toBe(400);
    expect((await trade(app, "guess", appRequest().secret)).status).toBe(429);
  });

  it("ends the app's session when it is revoked", async () => {
    const h = cloud();
    const { secret, fields } = appRequest();
    const code = (await answer(await signInBrowser(h), fields)).searchParams.get("code")!;
    const app = testBrowser(h);
    const session = AppSignInSession.parse(await (await trade(app, code, secret)).json());
    app.cookies.set(session.cookie.name, session.cookie.value);
    expect((await app.request("/api/board")).status).toBe(200);
    h.services.devices.revoke(session.device.id);
    expect((await app.request("/api/board")).status).toBe(401);
  });
});

describe("the codes", () => {
  it("expire a minute after the owner's yes", () => {
    let now = 0;
    const codes = createAppSignInCodes(() => now);
    const secret = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(secret).digest("base64url");
    const late = codes.issue({ challenge, computer: "bridge" });
    const early = codes.issue({ challenge, computer: "bridge" });
    now = APP_SIGN_IN_CODE_MS - 1;
    expect(codes.redeem(early, secret)).toEqual({ computer: "bridge", runner: null });
    now = APP_SIGN_IN_CODE_MS;
    expect(codes.redeem(late, secret)).toBeNull();
  });
});
