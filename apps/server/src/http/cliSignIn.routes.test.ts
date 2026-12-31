import {
  CLI_CODE_MS,
  CLI_SIGN_IN_CODE_PATH,
  CLI_SIGN_IN_PATH,
  CLI_SIGN_IN_TOKEN_PATH,
  CLI_YES_MS,
  type CliCode,
  type CliKeyReply,
  COMMANDS_PATH,
  SIGN_IN_PAGE_PATH,
} from "@repo/contracts";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_IDLE_MS } from "../services/access/devices.ts";
import { createCliSignIns } from "../services/access/cliSignIn.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { TEST_SIGN_IN } from "../test/serverConfig.ts";
import { testBrowser } from "../test/signIn.ts";

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await stopServers();
});

const hosted = () => boardsServer({ signIn: TEST_SIGN_IN });

const browserAt = (s: BoardsServer) =>
  testBrowser(
    { app: { request: (path: string, init: RequestInit) => ownFetch(`${s.server.url}${path}`, init) } as never },
    { origin: s.server.url, headers: {}, peer: "127.0.0.1" },
  );
type Browser = ReturnType<typeof browserAt>;

async function signedIn(s: BoardsServer): Promise<Browser> {
  const browser = browserAt(s);
  expect((await browser.request(await browser.callback())).status).toBe(302);
  return browser;
}

const form = (browser: Browser, path: string, fields: Record<string, string>) =>
  browser.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

/** A command line: it has a secret, and no browser's headers. */
function commandLine(s: BoardsServer, computer = "laptop") {
  const secret = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(secret).digest("base64url");
  const post = async (path: string, json: unknown, key?: string): Promise<{ status: number; body: unknown }> => {
    const res = await ownFetch(`${s.server.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(json),
    });
    return { status: res.status, body: await res.json() };
  };
  const fields = { challenge, port: "51234", state: "s".repeat(43), computer };
  return {
    secret,
    fields,
    link: `${CLI_SIGN_IN_PATH}?${new URLSearchParams(fields).toString()}`,
    ask: async () => (await post(CLI_SIGN_IN_CODE_PATH, { challenge, computer })).body as CliCode,
    key: async (code?: string) =>
      (await post(CLI_SIGN_IN_TOKEN_PATH, { secret, ...(code ? { code } : {}) })).body as CliKeyReply,
    whoami: (key: string) => post(COMMANDS_PATH, { command: "whoami" }, key),
  };
}

const codeIn = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("code")!;

describe("signing a command line in", () => {
  it("asks the owner in the browser, and gives the computer a key that runs commands", async () => {
    const s = await hosted();
    const cli = commandLine(s);
    const browser = await signedIn(s);
    const question = await browser.request(cli.link);
    expect(await question.text()).toContain("<strong>laptop</strong>");
    expect(question.headers.get("content-security-policy")).toContain("form-action 'self' http://127.0.0.1:*");

    const back = await form(browser, CLI_SIGN_IN_PATH, { ...cli.fields, decision: "allow" });
    expect(back.headers.get("location")).toMatch(/^http:\/\/127\.0\.0\.1:51234\/\?state=s{43}&code=/);
    const code = codeIn(back);
    const reply = await cli.key(code);
    expect(reply).toMatchObject({ state: "signed-in", device: { name: "laptop" }, server: s.server.url });
    const { key } = reply as { key: string };
    const me = await cli.whoami(key);
    expect(me.body).toMatchObject({ result: { data: { name: "laptop", agent: false, device: { kind: "cli" } } } });
    // The code is spent.
    expect(await cli.key(code)).toMatchObject({ state: "refused" });
  });

  it("adds no device once the server is moving, and leaves the code for when it isn't", async () => {
    const s = await hosted();
    const [here, there] = [commandLine(s), commandLine(s, "far")];
    const browser = await signedIn(s);
    const code = codeIn(await form(browser, CLI_SIGN_IN_PATH, { ...here.fields, decision: "allow" }));
    const { code: typed } = await there.ask();
    await form(browser, CLI_SIGN_IN_CODE_PATH, { code: typed, decision: "allow" });
    const devices = () => s.host.store.devices.list().filter((d) => d.kind === "cli");

    const moving = vi
      .spyOn(s.host.serverMoves!, "devicesRefusal")
      .mockReturnValue("The server is moving to https://new.example");
    for (const reply of [await here.key(code), await there.key()]) {
      expect(reply).toMatchObject({ state: "refused", why: expect.stringContaining("moving") });
      // Whoever asks is nobody yet.
      expect(JSON.stringify(reply)).not.toContain("new.example");
    }
    expect(devices()).toEqual([]);
    moving.mockRestore();
    expect(await here.key(code)).toMatchObject({ state: "signed-in" });
    expect(await there.key()).toMatchObject({ state: "signed-in" });
    expect(devices()).toHaveLength(2);
  });

  it("gives nothing for a code without its secret, nor after a minute", async () => {
    const s = await hosted();
    const cli = commandLine(s);
    const browser = await signedIn(s);
    const allow = async () => codeIn(await form(browser, CLI_SIGN_IN_PATH, { ...cli.fields, decision: "allow" }));
    expect(await commandLine(s).key(await allow())).toMatchObject({ state: "refused" });
    const code = await allow();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + CLI_YES_MS + 1 });
    expect(await cli.key(code)).toMatchObject({ state: "refused" });
  });

  it("goes back empty-handed when the owner cancels, and only ever to this computer", async () => {
    const s = await hosted();
    const cli = commandLine(s);
    const browser = await signedIn(s);
    const back = await form(browser, CLI_SIGN_IN_PATH, { ...cli.fields, decision: "cancel" });
    expect(back.headers.get("location")).toBe(`http://127.0.0.1:51234/?state=${cli.fields.state}&error=cancelled`);
    const odd = `${CLI_SIGN_IN_PATH}?${new URLSearchParams({ ...cli.fields, port: "1@evil.example" }).toString()}`;
    expect((await browser.request(odd)).status).toBe(400);
  });

  it("takes a browser that is signed in and can manage Cortex", async () => {
    const s = await hosted();
    const cli = commandLine(s);
    const stranger = await browserAt(s).request(cli.link);
    expect(stranger.status).toBe(303);
    const to = new URL(stranger.headers.get("location")!);
    expect(to.pathname).toBe(SIGN_IN_PAGE_PATH);
    expect(to.searchParams.get("returnTo")).toBe(cli.link);

    await signedIn(s);
    const second = await signedIn(s);
    const { code } = await cli.ask();
    for (const res of [
      await second.request(cli.link),
      await form(second, CLI_SIGN_IN_PATH, { ...cli.fields, decision: "allow" }),
      await second.request(CLI_SIGN_IN_CODE_PATH),
      await form(second, CLI_SIGN_IN_CODE_PATH, { code, decision: "allow" }),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("This device can&#39;t manage Cortex");
    }
    expect(await cli.key()).toEqual({ state: "waiting" });
  });

  it("signs in a computer without a browser with a code typed on another device", async () => {
    const s = await hosted();
    const cli = commandLine(s, "engine");
    const { code, url } = await cli.ask();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(url).toBe(`${s.server.url}${CLI_SIGN_IN_CODE_PATH}`);
    expect(await cli.key()).toEqual({ state: "waiting" });

    const browser = await signedIn(s);
    // A link can't fill the code in.
    expect(await (await browser.request(`${CLI_SIGN_IN_CODE_PATH}?code=${code}`)).text()).not.toContain(code);
    const which = await (
      await form(browser, CLI_SIGN_IN_CODE_PATH, { code: code.toLowerCase().replace("-", " ") })
    ).text();
    expect(which).toContain("Let “engine” sign in?");
    expect(which).toContain("If somebody sent you this code");
    expect(await cli.key()).toEqual({ state: "waiting" });

    await form(browser, CLI_SIGN_IN_CODE_PATH, { code, decision: "allow" });
    const reply = await cli.key();
    expect(reply).toMatchObject({ state: "signed-in", device: { name: "engine" } });
    expect(await cli.key()).toMatchObject({ state: "refused" });
    expect((await form(browser, CLI_SIGN_IN_CODE_PATH, { code })).status).toBe(400);
  });

  it("tells the computer that the owner said no, or never typed it", async () => {
    const s = await hosted();
    const browser = await signedIn(s);
    const cli = commandLine(s);
    const { code } = await cli.ask();
    await form(browser, CLI_SIGN_IN_CODE_PATH, { code, decision: "cancel" });
    expect(await cli.key()).toMatchObject({ state: "refused", why: expect.stringContaining("refused") });
    await cli.ask();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + CLI_CODE_MS + 1 });
    expect(await cli.key()).toMatchObject({ state: "refused", why: expect.stringContaining("in time") });
  });

  it("limits guesses at a code, and how many anybody can ask for", async () => {
    const s = await hosted();
    const browser = await signedIn(s);
    const answers = [];
    for (let i = 0; i < 11; i += 1) {
      answers.push((await form(browser, CLI_SIGN_IN_CODE_PATH, { code: "AAAA-AAAA" })).status);
    }
    expect(answers).toEqual([...Array.from({ length: 10 }, () => 400), 429]);
    expect((await commandLine(s).ask()) as unknown).toEqual({ error: "Too many tries. Wait a minute." });

    const signIns = createCliSignIns();
    const ask = (n: number) => signIns.ask({ challenge: String(n), computer: "x", address: null });
    for (let i = 0; i < 100; i += 1) expect(ask(i)).not.toBeNull();
    expect(ask(100)).toBeNull();
    // One that asks again takes its own place.
    expect(ask(5)).not.toBeNull();
  });

  it("ends a key that isn't used for as long as a browser's session", async () => {
    const s = await hosted();
    const cli = commandLine(s);
    const browser = await signedIn(s);
    const reply = await cli.key(codeIn(await form(browser, CLI_SIGN_IN_PATH, { ...cli.fields, decision: "allow" })));
    const { key } = reply as { key: string };
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + CLI_IDLE_MS - 60_000 });
    expect((await cli.whoami(key)).status).toBe(200);
    // Used since, so it goes on.
    vi.setSystemTime(start + CLI_IDLE_MS + 60_000);
    expect((await cli.whoami(key)).status).toBe(200);
    vi.setSystemTime(start + 3 * CLI_IDLE_MS);
    expect((await cli.whoami(key)).status).toBe(401);
  });
});
