import {
  APP_SIGN_IN_PATH,
  AUTHORIZE_PATH,
  CONNECT_CONFIRM_PATH,
  PASSKEY_NEW_OPTIONS_PATH,
  PASSKEY_NEW_PATH,
  PASSKEY_OPTIONS_PATH,
  PASSKEY_PATH,
  PASSKEY_SCRIPT_PATH,
  PASSKEYS_PATH,
  SESSION_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  type PasskeyList,
} from "@repo/contracts";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInConfig } from "../signInConfig.ts";
import { SETUP_CODE_MS, createPasskeysService } from "../services/access/passkeys.ts";
import { authorizeQuery, challengeOf, testMetadata } from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { testBrowser } from "../test/signIn.ts";
import { softAuthenticator, type Bend } from "../test/softAuthenticator.ts";

// Signing in with the owner's passkeys (docs/features/cortex.md#passkeys): a setup link adds the first, the passkey
// page signs in with any of them, and Settings lists and revokes them.

const ORIGIN = "https://board.example.com";

const PASSKEY_SIGN_IN: SignInConfig = {
  provider: { kind: "passkey" },
  ownerEmail: "",
  origin: ORIGIN,
  cookieSecret: "a cookie secret that only tests use",
};

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const server = () => createTestHarness({ role: "cortex", signIn: PASSKEY_SIGN_IN, readClientMetadata: testMetadata });
type Harness = ReturnType<typeof server>;

/** A browser at the server's public address, through a proxy on the same computer that adds nothing. */
const browserOf = (h: Harness) => testBrowser(h, { origin: ORIGIN, headers: {}, peer: "127.0.0.1" });
type Browser = ReturnType<typeof browserOf>;

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** Adds a passkey as the page's script would: asks for the options, makes it, posts it. */
async function addPasskey(
  browser: Browser,
  authenticator: ReturnType<typeof softAuthenticator>,
  { code = "", name = "Test key", bend }: { code?: string; name?: string; bend?: Bend } = {},
): Promise<Response> {
  const asked = await browser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
  if (asked.status !== 200) throw new Error(`The options answered ${asked.status}`);
  const options = (await asked.json()) as PublicKeyCredentialCreationOptionsJSON;
  const response = authenticator.create(options, ORIGIN, bend);
  return browser.request(PASSKEY_NEW_PATH, form({ response: JSON.stringify(response), name, code }));
}

/** The passkey page's options, out of the JSON block the script reads. */
async function signInOptions(browser: Browser): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const started = await browser.request(SIGN_IN_PATH);
  expect(started.headers.get("location")).toBe(PASSKEY_PATH);
  const page = await (await browser.request(PASSKEY_PATH)).text();
  const json = /<script type="application\/json" id="passkey-options">(.*?)<\/script>/s.exec(page)?.[1];
  if (!json) throw new Error("The passkey page has no options");
  return JSON.parse(json) as PublicKeyCredentialRequestOptionsJSON;
}

async function signIn(
  browser: Browser,
  authenticator: ReturnType<typeof softAuthenticator>,
  bend?: Bend,
): Promise<Response> {
  const response = authenticator.get(await signInOptions(browser), ORIGIN, bend);
  return browser.request(PASSKEY_PATH, form({ response: JSON.stringify(response) }));
}

/** Signs in as the page's script does when the page's own options no longer count. */
async function signInWithNewOptions(
  browser: Browser,
  authenticator: ReturnType<typeof softAuthenticator>,
  to: { returnTo?: string; connect?: string },
): Promise<Response> {
  const asked = await browser.request(PASSKEY_OPTIONS_PATH, { method: "POST", json: to });
  expect(asked.status).toBe(200);
  const response = authenticator.get((await asked.json()) as PublicKeyCredentialRequestOptionsJSON, ORIGIN);
  return browser.request(PASSKEY_PATH, form({ response: JSON.stringify(response) }));
}

/** A server whose owner added one passkey with a setup link, and the browser that did it. */
async function withPasskey() {
  const h = server();
  const authenticator = softAuthenticator();
  const owner = browserOf(h);
  const added = await addPasskey(owner, authenticator, { code: h.services.passkeys.issueSetupCode() });
  expect(added.status).toBe(302);
  return { h, authenticator, owner };
}

describe("the first passkey, with a setup link", () => {
  it("adds it and signs the browser that opened the link in", async () => {
    const h = server();
    const code = h.services.passkeys.issueSetupCode();
    const browser = browserOf(h);
    const page = await browser.request(PASSKEY_NEW_PATH);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await page.text()).toContain(`src="${PASSKEY_SCRIPT_PATH}"`);

    const asked = await browser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    const options = (await asked.json()) as PublicKeyCredentialCreationOptionsJSON;
    // Bound to the public address's name, as a passkey has to be; and one the device can offer by itself.
    expect(options.rp.id).toBe("board.example.com");
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });

    const authenticator = softAuthenticator();
    const response = authenticator.create(options, ORIGIN);
    const added = await browser.request(
      PASSKEY_NEW_PATH,
      form({ response: JSON.stringify(response), name: "MacBook", code }),
    );
    expect(added.status).toBe(302);
    expect(added.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(await (await browser.request(SESSION_PATH)).json()).toMatchObject({ owner: true, signIn: "passkey" });
    // It signed this browser in, so it has been used.
    expect(h.services.passkeys.list()).toEqual([
      expect.objectContaining({ name: "MacBook", lastUsedAt: expect.any(String) }),
    ]);
  });

  it("offers ES256, EdDSA and RS256 for a new passkey, and nothing else", async () => {
    const h = server();
    const code = h.services.passkeys.issueSetupCode();
    const asked = await browserOf(h).request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    const { pubKeyCredParams } = (await asked.json()) as PublicKeyCredentialCreationOptionsJSON;
    // softAuthenticator makes an ES256 key whatever is offered, so no ceremony here would notice another list.
    expect(pubKeyCredParams.map(({ alg }) => alg)).toEqual([-7, -8, -257]);
  });

  it("works once", async () => {
    const h = server();
    const code = h.services.passkeys.issueSetupCode();
    expect((await addPasskey(browserOf(h), softAuthenticator(), { code })).status).toBe(302);
    const again = await browserOf(h).request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toContain("used, expired");
    expect(h.services.passkeys.count()).toBe(1);
  });

  it("is used up only by a passkey that verifies", async () => {
    const h = server();
    const code = h.services.passkeys.issueSetupCode();
    const refused = await addPasskey(browserOf(h), softAuthenticator(), {
      code,
      bend: { origin: "https://evil.example" },
    });
    expect(refused.status).toBe(400);
    expect(h.services.passkeys.count()).toBe(0);
    expect((await addPasskey(browserOf(h), softAuthenticator(), { code })).status).toBe(302);
  });

  it("stops working after half an hour, and when a new one is made", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = server();
    const old = h.services.passkeys.issueSetupCode();
    const code = h.services.passkeys.issueSetupCode();
    expect(h.services.passkeys.setupCodeLive(old)).toBe(false);
    expect(h.services.passkeys.setupCodeLive(code)).toBe(true);
    vi.setSystemTime(Date.now() + SETUP_CODE_MS + 1000);
    expect(h.services.passkeys.setupCodeLive(code)).toBe(false);
    const asked = await browserOf(h).request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    expect(asked.status).toBe(403);
  });

  it("is needed by a browser that isn't signed in", async () => {
    const h = server();
    const browser = browserOf(h);
    const asked = await browser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: {} });
    expect(asked.status).toBe(403);
    expect(((await asked.json()) as { error: string }).error).toContain("Sign in first");
    // Straight to the form, without asking for options first.
    const posted = await browser.request(PASSKEY_NEW_PATH, form({ response: "{}", name: "x" }));
    expect(posted.status).toBe(400);
    expect(h.services.passkeys.count()).toBe(0);
  });

  it("isn't asked for by a program: the options need a page's Origin", async () => {
    const h = server();
    const code = h.services.passkeys.issueSetupCode();
    const asked = await browserOf(h).request(PASSKEY_NEW_OPTIONS_PATH, {
      method: "POST",
      json: { code },
      origin: null,
    });
    expect(asked.status).toBe(403);
  });
});

describe("adding a passkey while the board is opened in another tab", () => {
  it("still takes the new one, with a setup link after the old ones were lost", async () => {
    const { h } = await withPasskey();
    const browser = browserOf(h);
    const code = h.services.passkeys.issueSetupCode();
    const asked = await browser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    const options = (await asked.json()) as PublicKeyCredentialCreationOptionsJSON;
    // The other tab's sign-in page starts a challenge of its own just by opening.
    await signInOptions(browser);
    const response = softAuthenticator().create(options, ORIGIN);
    const added = await browser.request(
      PASSKEY_NEW_PATH,
      form({ response: JSON.stringify(response), name: "New key", code }),
    );
    expect(added.status).toBe(302);
    expect(h.services.passkeys.count()).toBe(2);
    expect((await browser.request("/api/board")).status).toBe(200);
  });

  it("leaves the other tab's sign-in alone", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const options = await signInOptions(browser);
    const code = h.services.passkeys.issueSetupCode();
    await browser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
    const answer = authenticator.get(options, ORIGIN);
    expect((await browser.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(302);
  });
});

describe("signing in with a passkey", () => {
  it("says how to make a setup link while there is no passkey", async () => {
    const h = server();
    const browser = browserOf(h);
    await browser.request(SIGN_IN_PATH);
    const page = await (await browser.request(PASSKEY_PATH)).text();
    expect(page).toContain("No passkey yet");
    expect(page).toContain("sign-in setup");
  });

  it("signs the owner in, back to where they set out, and notes when the passkey was used", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    // One page from a board link to the passkey, which says it all.
    const opened = await browser.request("/?task=7", { headers: { accept: "text/html" } });
    const signInPage = await browser.request(opened.headers.get("location")!);
    expect(signInPage.status).toBe(302);
    const page = await (await browser.request(signInPage.headers.get("location")!)).text();
    expect(page).toContain("Sign in with a passkey");
    expect(page).toContain("This board is private: sign in with a passkey you added to it");
    const options = JSON.parse(/id="passkey-options">(.*?)<\/script>/s.exec(page)![1]!);
    const signedIn = await browser.request(
      PASSKEY_PATH,
      form({ response: JSON.stringify(authenticator.get(options, ORIGIN)) }),
    );
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}/?task=7`);
    expect((await browser.request("/api/board")).status).toBe(200);
    expect(h.services.passkeys.list()[0]!.lastUsedAt).not.toBeNull();
  });

  it("refuses an answer to another challenge, so one can't be replayed", async () => {
    const { h, authenticator } = await withPasskey();
    const first = browserOf(h);
    const answer = authenticator.get(await signInOptions(first), ORIGIN);
    expect((await first.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(302);
    const second = browserOf(h);
    await signInOptions(second);
    const replayed = await second.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }));
    expect(replayed.status).toBe(403);
    expect(second.cookies.size).toBe(0);
  });

  it("refuses an answer brought back with a copy of the cookie it was made for", async () => {
    const { h, authenticator } = await withPasskey();
    const first = browserOf(h);
    // A passkey that keeps no counter (many synced ones report 0), so the counter can't tell a replay.
    const answer = authenticator.get(await signInOptions(first), ORIGIN, { counter: 0 });
    const copy = browserOf(h);
    for (const [name, value] of first.cookies) copy.cookies.set(name, value);
    expect((await first.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(302);
    // The same challenge and the same answer, from somebody who copied both: the challenge is spent.
    expect((await copy.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(403);
  });

  it("refuses it through another board's app too, which checks the same passkeys", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const options = await signInOptions(browser);
    const answer = authenticator.get(options, ORIGIN, { counter: 0 });
    expect((await browser.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(302);
    // Each board's app, and the one for a board id nobody has, makes a passkeys service of its own. The challenge
    // is spent before any passkey is looked up, so this one needs no store.
    const core = { server: {}, now: () => new Date() } as unknown as Parameters<typeof createPasskeysService>[0];
    const another = createPasskeysService(core, { rpName: "test" });
    await expect(another.authenticate(answer, { origin: ORIGIN, challenge: options.challenge })).rejects.toThrow(
      /used already/,
    );
  });

  it("refuses a signing-in cookie more than ten minutes old, even a copy a browser didn't drop", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const answer = authenticator.get(await signInOptions(browser), ORIGIN);
    const later = Date.now() + 11 * 60 * 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await browser.request(PASSKEY_PATH, form({ response: JSON.stringify(answer) }))).status).toBe(400);
  });

  it("refuses a counter that went back, which is what a copied authenticator looks like", async () => {
    const { h, authenticator } = await withPasskey();
    expect((await signIn(browserOf(h), authenticator)).status).toBe(302);
    expect((await signIn(browserOf(h), authenticator)).status).toBe(302);
    expect((await signIn(browserOf(h), authenticator, { counter: 1 })).status).toBe(403);
  });

  it("refuses an answer made for another site or at another address", async () => {
    const { h, authenticator } = await withPasskey();
    expect((await signIn(browserOf(h), authenticator, { origin: "https://evil.example" })).status).toBe(403);
    expect((await signIn(browserOf(h), authenticator, { rpId: "evil.example" })).status).toBe(403);
    expect((await signIn(browserOf(h), authenticator)).status).toBe(302);
  });

  it("refuses a passkey that isn't one of the board's", async () => {
    const { h } = await withPasskey();
    const res = await signIn(browserOf(h), softAuthenticator());
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("isn&#39;t one of this board&#39;s");
  });

  it("refuses an address that keeps failing for a minute, even with the owner's passkey", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { h, authenticator } = await withPasskey();
    const guesser = browserOf(h);
    for (let i = 0; i < 10; i++) expect((await signIn(guesser, softAuthenticator())).status).toBe(403);
    const refused = await signIn(guesser, authenticator);
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("Too many tries");
    // The setup link's options and a new passkey are refused alike, before any check of the code.
    const options = await guesser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code: "guess" } });
    expect(options.status).toBe(429);
    expect((await guesser.request(PASSKEY_NEW_PATH, form({ response: "{}", code: "guess" }))).status).toBe(429);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await signIn(guesser, authenticator)).status).toBe(302);
  });

  it("counts a setup link that is used, expired or not the board's as a failure", async () => {
    const h = server();
    const guesser = browserOf(h);
    const ask = () => guesser.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code: "guess" } });
    for (let i = 0; i < 10; i++) expect((await ask()).status).toBe(403);
    expect((await ask()).status).toBe(429);
  });

  it("signs in at the first click from a page left open past its challenge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    await browser.request(`${PASSKEY_PATH}?returnTo=%2F%3Ftask%3D7`);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    browser.cookies.clear();
    const signedIn = await signInWithNewOptions(browser, authenticator, { returnTo: "/?task=7" });
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}/?task=7`);
    // Loaded again instead, it goes on to the board: there is nothing left to ask.
    const again = await browser.request(`${PASSKEY_PATH}?returnTo=%2F%3Ftask%3D7`);
    expect(again.headers.get("location")).toBe(`${ORIGIN}/?task=7`);
  });

  it("brings each of two tabs back to its own page, though they share the cookie", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    await browser.request(`${PASSKEY_PATH}?returnTo=%2F%3Ftask%3D7`);
    await browser.request(`${PASSKEY_PATH}?returnTo=%2F%3Ftask%3D8`);
    const signedIn = await signInWithNewOptions(browser, authenticator, { returnTo: "/?task=7" });
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}/?task=7`);
  });

  it("gives new options to a page of this server only, and never a way to another site", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const program = await browser.request(PASSKEY_OPTIONS_PATH, { method: "POST", json: {}, origin: null });
    expect(program.status).toBe(403);
    const signedIn = await signInWithNewOptions(browser, authenticator, { returnTo: "//evil.example/" });
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}/`);
  });

  it("asks to start again without the signing-in cookie", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const options = await signInOptions(browser);
    browser.cookies.clear();
    const res = await browser.request(
      PASSKEY_PATH,
      form({ response: JSON.stringify(authenticator.get(options, ORIGIN)) }),
    );
    expect(res.status).toBe(400);
  });
});

describe("the owner's passkeys in Settings", () => {
  it("adds another while signed in, without a setup link, and comes back to Settings", async () => {
    const { owner } = await withPasskey();
    const asked = await owner.request(PASSKEY_NEW_OPTIONS_PATH, {
      method: "POST",
      json: { returnTo: "/settings/source-control" },
    });
    const options = (await asked.json()) as PublicKeyCredentialCreationOptionsJSON;
    // The device isn't offered to make one it has already.
    expect(options.excludeCredentials).toHaveLength(1);
    const response = softAuthenticator().create(options, ORIGIN);
    const added = await owner.request(PASSKEY_NEW_PATH, form({ response: JSON.stringify(response), name: "Phone" }));
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe(`${ORIGIN}/settings/source-control`);
    const list = (await (await owner.request(PASSKEYS_PATH)).json()) as PasskeyList;
    expect(list.passkeys.map((p) => p.name)).toEqual(["Test key", "Phone"]);
    // Added, not signed in with: this browser was signed in already.
    expect(list.passkeys.find((p) => p.name === "Phone")?.lastUsedAt).toBeNull();
  });

  it("adds none in a browser that can't manage Cortex, which a setup link lets both", async () => {
    const { h, owner, authenticator } = await withPasskey();
    const other = browserOf(h);
    expect((await signIn(other, authenticator)).status).toBe(302);
    const manages = async (b: Browser) =>
      ((await (await b.request(SESSION_PATH)).json()) as { canManage: boolean }).canManage;
    expect([await manages(owner), await manages(other)]).toEqual([true, false]);

    expect((await other.request(PASSKEYS_PATH)).status).toBe(403);
    const asked = await other.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: {} });
    expect(asked.status).toBe(403);
    expect(await asked.text()).toContain("can't manage Cortex");
    // With options it got while it could.
    const { id } = h.services.devices.list().find((d) => d.kind === "browser" && !d.canManage)!;
    h.services.devices.setCanManage(id, true);
    const options = (await (
      await other.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: {} })
    ).json()) as PublicKeyCredentialCreationOptionsJSON;
    h.services.devices.setCanManage(id, false);
    const response = JSON.stringify(softAuthenticator().create(options, ORIGIN));
    expect((await other.request(PASSKEY_NEW_PATH, form({ response, name: "Phone" }))).status).toBe(403);
    expect(h.services.passkeys.list()).toHaveLength(1);

    const code = h.services.passkeys.issueSetupCode();
    expect((await addPasskey(other, softAuthenticator(), { name: "Phone", code })).status).toBe(302);
    expect(await manages(other)).toBe(true);
  });

  it("renames and revokes them, but never the last", async () => {
    const { h, owner } = await withPasskey();
    const [only] = h.services.passkeys.list();
    const renamed = await owner.request(`${PASSKEYS_PATH}/${only!.id}`, { method: "PATCH", json: { name: "Laptop" } });
    expect(await renamed.json()).toMatchObject({ name: "Laptop" });
    const refused = await owner.request(`${PASSKEYS_PATH}/${only!.id}`, { method: "DELETE" });
    expect(refused.status).toBe(409);

    expect((await addPasskey(owner, softAuthenticator(), { name: "Phone" })).status).toBe(303);
    expect((await owner.request(`${PASSKEYS_PATH}/${only!.id}`, { method: "DELETE" })).status).toBe(204);
    expect(h.services.passkeys.list().map((p) => p.name)).toEqual(["Phone"]);
  });

  it("are the owner's browser's alone: an agent's credential gets no list", async () => {
    const { h } = await withPasskey();
    const res = await h.request(PASSKEYS_PATH, { headers: { host: "board.example.com" } });
    expect([401, 403]).toContain(res.status);
  });

  it("a revoked passkey can't sign in", async () => {
    const { h, owner, authenticator } = await withPasskey();
    expect((await addPasskey(owner, softAuthenticator(), { name: "Phone" })).status).toBe(303);
    const [first] = h.services.passkeys.list();
    expect((await owner.request(`${PASSKEYS_PATH}/${first!.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await signIn(browserOf(h), authenticator)).status).toBe(403);
  });
});

describe("what signing in leads to, with a passkey", () => {
  /** The passkey page's options, once something has sent the browser there to sign in. */
  async function optionsAfter(browser: Browser, started: Response) {
    expect(started.status).toBe(302);
    const page = await (await browser.request(started.headers.get("location")!)).text();
    return JSON.parse(/id="passkey-options">(.*?)<\/script>/s.exec(page)![1]!) as PublicKeyCredentialRequestOptionsJSON;
  }

  it("an app connecting by signing in: the owner signs in with a passkey, then is asked", async () => {
    const { h, authenticator, owner: browser } = await withPasskey();
    const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery({ resource: `${ORIGIN}/mcp` })}`);
    expect(started.headers.get("location")).toMatch(new RegExp(`^${PASSKEY_PATH}\\?connect=`));
    const options = await optionsAfter(browser, started);
    const signedIn = await browser.request(
      PASSKEY_PATH,
      form({ response: JSON.stringify(authenticator.get(options, ORIGIN)) }),
    );
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}${CONNECT_CONFIRM_PATH}`);
    const confirm = await browser.request(CONNECT_CONFIRM_PATH);
    expect(confirm.status).toBe(200);
    expect(await confirm.text()).toContain('name="nonce"');
    // Signing in to connect an app leaves this browser as it was.
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toHaveLength(1);
  });

  it("an app connecting from a page whose challenge was replaced still gets its confirm page", async () => {
    const { h, authenticator, owner: browser } = await withPasskey();
    const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery({ resource: `${ORIGIN}/mcp` })}`);
    const page = await (await browser.request(started.headers.get("location")!)).text();
    const connect = /data-connect="([^"]+)"/.exec(page)![1]!;
    const signedIn = await signInWithNewOptions(browser, authenticator, { returnTo: "/", connect });
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}${CONNECT_CONFIRM_PATH}`);
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toHaveLength(1);
  });

  it("the desktop app's question comes back once the owner has signed in with a passkey", async () => {
    const { h, authenticator } = await withPasskey();
    const browser = browserOf(h);
    const question = `${APP_SIGN_IN_PATH}?${new URLSearchParams({
      challenge: challengeOf("a-secret-of-the-desktop-app-thirty-two-bytes"),
      port: "49152",
      state: challengeOf("the app's state"),
      computer: "laptop",
    }).toString()}`;
    const asked = await browser.request(question);
    const toSignIn = new URL(asked.headers.get("location")!);
    expect(toSignIn.pathname).toBe(SIGN_IN_PAGE_PATH);
    const started = await browser.request(toSignIn.pathname + toSignIn.search);
    const options = await optionsAfter(browser, started);
    const signedIn = await browser.request(
      PASSKEY_PATH,
      form({ response: JSON.stringify(authenticator.get(options, ORIGIN)) }),
    );
    expect(signedIn.headers.get("location")).toBe(`${ORIGIN}${question}`);
    expect(await (await browser.request(question)).text()).toContain("Let the app sign in");
  });
});
