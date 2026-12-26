import {
  APP_SIGN_IN_PATH,
  AUTHORIZE_PATH,
  BRAND,
  GITHUB_APP_CONNECT_PATH,
  PASSKEY_NEW_OPTIONS_PATH,
  PASSKEY_NEW_PATH,
  PASSKEY_PATH,
  PASSKEY_SCRIPT_PATH,
  SERVER_MOVE_ALLOW_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
} from "@repo/contracts";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import { authorizeInBrowser, authorizeQuery, testMetadata } from "../test/connectApp.ts";
import { boardsServer, stopServers } from "../test/boards.ts";
import { createTestHarness, TEST_SIGN_IN } from "../test/harness.ts";
import { ownerBrowser } from "../test/moves.ts";
import { managingBrowser, testBrowser } from "../test/signIn.ts";
import { softAuthenticator } from "../test/softAuthenticator.ts";
import { SIGNED_OUT_PATH } from "./publicGuard.ts";

// Every kind of page the server makes itself, asked for as a browser would: each has the product's look, and none a
// policy looser than the one it needs.

const cortex = () => createTestHarness({ role: "cortex", readClientMetadata: testMetadata });
const ORIGIN = "http://127.0.0.1:4317";
const passkeyCortex = () =>
  createTestHarness({
    role: "cortex",
    signIn: {
      provider: { kind: "passkey" },
      ownerEmail: "",
      origin: ORIGIN,
      cookieSecret: "a cookie secret that only tests use",
    },
  });

const random = "a".repeat(43);
const appQuestion = `${APP_SIGN_IN_PATH}?${new URLSearchParams({ challenge: random, state: random, port: "51234", computer: "bridge" }).toString()}`;
const moveQuestion = `${SERVER_MOVE_ALLOW_PATH}?${new URLSearchParams({ challenge: random, state: random, from: "https://old.example.com" }).toString()}`;

const policy = (forms = "'self'", script = "") =>
  `default-src 'none';${script} style-src 'unsafe-inline'; connect-src 'self'; form-action ${forms}; frame-ancestors 'none'; base-uri 'none'`;
const RUNS_OURS = " script-src 'self';";

const asStranger = (path: string) => () => testBrowser(cortex()).request(path);
const asOwner = (path: string) => async () => (await managingBrowser(cortex())).request(path);

/** A whole server, for what a server move asks. */
const onServer = (path: string) => async () =>
  (await ownerBrowser(await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN }))).request(path);

/** Each page, its status and the whole of its policy. */
const PAGES: ReadonlyArray<[name: string, status: number, policy: string, ask: () => Promise<Response>]> = [
  ["sign in", 200, policy(), asStranger(SIGN_IN_PAGE_PATH)],
  ["the stand-in", 200, policy(), asStranger(STAND_IN_PATH)],
  ["signed out", 200, policy(), asStranger(SIGNED_OUT_PATH)],
  ["a sign-in that took too long", 400, policy(), asStranger("/auth/callback?state=x&code=y")],
  [
    "too many tries",
    429,
    policy(),
    async () => {
      const browser = testBrowser(cortex());
      for (let i = 0; i < 30; i++) {
        const res = await browser.request(`${AUTHORIZE_PATH}?client_id=nobody`);
        if (res.status === 429) return res;
      }
      throw new Error("It never stopped asking");
    },
  ],
  [
    "another account",
    403,
    policy(),
    async () => {
      const browser = testBrowser(cortex());
      return browser.request(await browser.callback("stranger"));
    },
  ],
  ["let the app sign in", 200, policy("'self' http://127.0.0.1:*"), asOwner(appQuestion)],
  ["not the app's link", 400, policy(), asOwner(APP_SIGN_IN_PATH)],
  [
    "connect an app",
    200,
    policy("'self' https://app.example.com"),
    async () => {
      const h = cortex();
      const { browser } = await authorizeInBrowser(h);
      // Again, up to the question itself.
      const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery()}`);
      const standIn = new URL(started.headers.get("location")!, ORIGIN).searchParams;
      const code = `owner.${standIn.get("code_challenge")}`;
      const back = await browser.request(
        `/auth/callback?${new URLSearchParams({ state: standIn.get("state")!, code }).toString()}`,
      );
      return browser.request(new URL(back.headers.get("location")!, ORIGIN).pathname);
    },
  ],
  ["an app that can't connect", 400, policy(), asStranger(`${AUTHORIZE_PATH}?client_id=nobody`)],
  ["move a server here", 200, policy("'self' https://old.example.com"), onServer(moveQuestion)],
  ["not a server move's link", 400, policy(), onServer(SERVER_MOVE_ALLOW_PATH)],
  ["connect GitHub", 200, policy("https://github.com"), asOwner(GITHUB_APP_CONNECT_PATH)],
  [
    "no passkey yet",
    200,
    policy(),
    async () => {
      const browser = testBrowser(passkeyCortex());
      await browser.request(SIGN_IN_PATH);
      return browser.request(PASSKEY_PATH);
    },
  ],
  [
    "sign in with a passkey",
    200,
    policy(undefined, RUNS_OURS),
    async () => {
      const h = passkeyCortex();
      const code = h.services.passkeys.issueSetupCode();
      const owner = testBrowser(h);
      const asked = await owner.request(PASSKEY_NEW_OPTIONS_PATH, { method: "POST", json: { code } });
      const made = softAuthenticator().create((await asked.json()) as PublicKeyCredentialCreationOptionsJSON, ORIGIN);
      await owner.request(PASSKEY_NEW_PATH, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ response: JSON.stringify(made), name: "Key", code }).toString(),
      });
      const browser = testBrowser(h);
      await browser.request(SIGN_IN_PATH);
      return browser.request(PASSKEY_PATH);
    },
  ],
  ["add a passkey", 200, policy(undefined, RUNS_OURS), () => testBrowser(passkeyCortex()).request(PASSKEY_NEW_PATH)],
];

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stopServers();
});

describe("the server's own pages", () => {
  it.each(PAGES)("%s: the look, and no looser policy for it", async (_name, status, expected, ask) => {
    const res = await ask();
    expect(res.status).toBe(status);
    expect(res.headers.get("content-security-policy")).toBe(expected);
    const html = await res.text();
    expect(html).toContain(`<span>${BRAND.name}</span></div><h1>`);
    // The picture is for the eye only, and stands before a heading that says what the page is.
    expect(html.match(/<svg class="(sky|cortex)"[^>]*aria-hidden="true"/g)).toHaveLength(2);
    expect(html.match(/<h1>/g)).toHaveLength(1);
    // Nothing on the page asks for a script, an image or a style: the policy would refuse it, and leave a hole.
    const runs = expected.includes(RUNS_OURS) ? [`<script src="${PASSKEY_SCRIPT_PATH}" defer>`] : null;
    // (The passkey pages' options are data, which no policy runs.)
    expect(html.replace(/<script type="application\/json"[^>]*>/, "").match(/<script[^>]*>/g)).toEqual(runs);
    expect(html).not.toMatch(/<(img|link|iframe|object|image|use)\b|@import|\son\w+=|url\((?!#)/);
  });
});
