import { GITHUB_APP_CONNECT_PATH, GITHUB_APP_PATH, normalizeLogin, type GithubStatus } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubBotsService } from "../../services/access/githubBots.ts";
import type { Secret, SecretsService } from "../../services/access/secrets.ts";
import { connectForm, createFakeGithubApp } from "../../test/fakeGithubApp.ts";
import { createTestHarness } from "../../test/harness.ts";
import { signInBrowser, testBrowser } from "../../test/signIn.ts";
import {
  createGithubApp,
  GITHUB_APP_PERMISSIONS,
  GITHUB_APP_SECRET,
  githubAppManifest,
  githubRepositories,
  STATE_TTL_MS,
  TOKEN_MARGIN_MS,
  type GithubAppStart,
} from "./githubApp.ts";

const ORIGIN = "https://board.example.com";

/** The server's secrets, unsealed: what a test of the app alone needs. */
function memorySecrets(): SecretsService & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: (name): Secret => (values.has(name) ? { state: "ok", value: values.get(name)! } : { state: "none" }),
    set: (name, value) => void values.set(name, value),
    remove: (name) => void values.delete(name),
  };
}

/** The bots the server remembers, in memory. */
function memoryBots(): GithubBotsService {
  const bots = new Set<string>();
  return { list: () => [...bots], remember: (login) => void bots.add(normalizeLogin(login)) };
}

function setup(repositories = ["kay/board"], owner: Parameters<typeof createFakeGithubApp>[0] = {}) {
  let now = Date.parse("2026-12-15T10:00:00Z");
  const github = createFakeGithubApp({ now: () => now, ...owner });
  const secrets = memorySecrets();
  const bots = memoryBots();
  const make = (repos: string[]) =>
    createGithubApp({ secrets, bots, repositories: () => repos, fetch: github.fetch, now: () => now });
  const app = make(repositories);
  /** Goes through GitHub's page: the state from `start` comes back with a fresh code. */
  const connect = async () => {
    const { action } = app.start(ORIGIN);
    const state = new URL(action).searchParams.get("state")!;
    return app.finish(github.issueCode(), state);
  };
  return { github, secrets, app, make, connect, advance: (ms: number) => (now += ms) };
}

const stateOf = (start: GithubAppStart) => new URL(start.action).searchParams.get("state")!;

describe("the manifest", () => {
  it("asks for what the board uses, and makes a private app", () => {
    const manifest = githubAppManifest(ORIGIN);
    expect(manifest).toMatchObject({
      public: false,
      redirect_url: `${ORIGIN}/api/github-app/callback`,
      setup_url: `${ORIGIN}/api/github-app/installed`,
      default_events: [],
      default_permissions: GITHUB_APP_PERMISSIONS,
    });
    expect(Object.keys(GITHUB_APP_PERMISSIONS).sort()).toEqual(
      ["actions", "checks", "contents", "issues", "metadata", "pull_requests", "statuses"].sort(),
    );
    // GitHub's longest name.
    expect(String(manifest.name).length).toBeLessThanOrEqual(34);
  });

  it.each([
    ["this computer's", "http://127.0.0.1:4319"],
    ["one on the owner's network", "http://192.168.1.20:4319"],
    ["a public one", ORIGIN],
  ])("names no webhook, whose address GitHub checks even while it is off, from %s", (_, origin) => {
    const manifest = githubAppManifest(origin);
    expect(manifest).not.toHaveProperty("hook_attributes");
    expect(manifest).toMatchObject({ url: origin, redirect_url: `${origin}/api/github-app/callback` });
  });
});

describe("connecting", () => {
  it("trades GitHub's code for the app when the state is the one it set out with", async () => {
    const { app, connect, github } = setup();
    expect(app.connected()).toBe("none");
    expect(await connect()).toEqual({
      slug: github.app.slug,
      installUrl: `https://github.com/apps/${github.app.slug}/installations/new`,
    });
    expect(app.connected()).toBe("ok");
    expect(app.botLogin()).toBe(`${github.app.slug}[bot]`);
  });

  it("refuses a forged state, and one used already", async () => {
    const { app, github } = setup();
    const start = app.start(ORIGIN);
    await expect(app.finish(github.issueCode(), "forged")).rejects.toThrow("wasn't started here");
    await app.finish(github.issueCode(), stateOf(start));
    await expect(app.finish(github.issueCode(), stateOf(start))).rejects.toThrow("already used");
    // A new start replaces the one before.
    const first = app.start(ORIGIN);
    const second = app.start(ORIGIN);
    await expect(app.finish(github.issueCode(), stateOf(first))).rejects.toThrow("wasn't started here");
    await app.finish(github.issueCode(), stateOf(second));
  });

  it("refuses a state older than ten minutes, and can't use it after", async () => {
    const { app, github, advance } = setup();
    const start = app.start(ORIGIN);
    advance(STATE_TTL_MS + 1);
    await expect(app.finish(github.issueCode(), stateOf(start))).rejects.toThrow("ten minutes");
    await expect(app.finish(github.issueCode(), stateOf(start))).rejects.toThrow("already used");
    expect(app.connected()).toBe("none");
  });

  it("says so when GitHub won't take the code back", async () => {
    const { app, github } = setup();
    const code = github.issueCode();
    await app.finish(code, stateOf(app.start(ORIGIN)));
    // Codes work once (and for an hour); the fake forgets a traded one.
    await expect(app.finish(code, stateOf(app.start(ORIGIN)))).rejects.toThrow("works once, for an hour");
    await expect(app.finish("not a code!", stateOf(app.start(ORIGIN)))).rejects.toThrow("isn't one");
  });

  it("keeps GitHub disconnected after a conversion that was under way (M42)", async () => {
    const { github, secrets, make, connect } = setup();
    await connect();
    // Another board's app over the same secrets, whose conversion GitHub answers only after Disconnect.
    let resume: (() => void) | null = null;
    const held = new Promise<void>((resolve) => (resume = resolve));
    let paused = true;
    let begin!: () => void;
    const began = new Promise<void>((resolve) => (begin = resolve));
    const slow = createGithubApp({
      secrets,
      bots: memoryBots(),
      repositories: () => [],
      fetch: async (...args) => {
        const res = await github.fetch(...args);
        if (paused) {
          begin();
          await held;
        }
        return res;
      },
    });
    const pending = slow.finish(github.issueCode(), stateOf(slow.start(ORIGIN)));
    await began;
    const other = make([]);
    other.disconnect();
    expect(other.connected()).toBe("none");
    paused = false;
    resume!();
    await expect(pending).rejects.toThrow("disconnected, or connected again");
    expect(other.connected()).toBe("none");
    expect(secrets.values.size).toBe(0);
  });

  it("forgets the app when disconnected", async () => {
    const { app, connect, github } = setup();
    await connect();
    github.install({ id: 1, account: "kay", repositories: ["board"] });
    await app.tokens.get("github.com", "kay/board");
    app.disconnect();
    expect(app.connected()).toBe("none");
    await expect(app.tokens.get("github.com", "kay/board")).rejects.toMatchObject({ kind: "not_signed_in" });
  });
});

describe("tokens", () => {
  it("opens one repository at a time, keeps it, and asks again before its hour ends", async () => {
    const { app, connect, github, advance } = setup(["kay/board", "kay/site"]);
    await connect();
    github.install({ id: 7, account: "kay", repositories: ["board", "site"] });
    const first = await app.tokens.get("github.com", "Kay/Board");
    expect(first.cached).toBe(false);
    expect(github.tokens.get(first.token)?.repo).toBe("kay/board");
    expect(github.requests.at(-1)).toMatchObject({ body: { repositories: ["board"] } });
    expect(await app.tokens.get("github.com", "kay/board")).toEqual({ token: first.token, cached: true });
    const site = await app.tokens.get("github.com", "kay/site");
    expect(site.token).not.toBe(first.token);

    advance(60 * 60_000 - TOKEN_MARGIN_MS - 60_000);
    expect((await app.tokens.get("github.com", "kay/board")).token).toBe(first.token);
    advance(2 * 60_000);
    const renewed = await app.tokens.get("github.com", "kay/board");
    expect(renewed).toMatchObject({ cached: false });
    expect(renewed.token).not.toBe(first.token);
  });

  it("refuses a repository none of the board's projects names, and a call about none", async () => {
    const { app, connect, github } = setup(["kay/board"]);
    await connect();
    github.install({ id: 7, account: "kay", repositories: null });
    await expect(app.tokens.get("github.com", "kay/secret")).rejects.toThrow("isn't the repository of a project");
    await expect(app.tokens.get("github.com", null)).rejects.toThrow("which repository");
    await expect(app.tokens.get("ghe.example.com", "kay/board")).rejects.toMatchObject({ kind: "not_signed_in" });
  });

  it("says the app isn't installed, and notices an installation removed or added", async () => {
    const { app, connect, github, advance } = setup(["kay/board"]);
    await connect();
    await expect(app.tokens.get("github.com", "kay/board")).rejects.toThrow("isn't installed on kay/board");
    github.install({ id: 9, account: "kay", repositories: ["other"] });
    advance(60_000);
    await expect(app.tokens.get("github.com", "kay/board")).rejects.toThrow("isn't installed on kay/board");
    github.uninstall(9);
    github.install({ id: 10, account: "kay", repositories: ["board"] });
    advance(60_000);
    expect(await app.tokens.get("github.com", "kay/board")).toMatchObject({ cached: false });
    expect(await app.canMerge("kay/board")).toBe(true);

    // Removed on GitHub: the token GitHub refuses is dropped, and asking again says so.
    github.uninstall(10);
    app.tokens.clear("github.com", "kay/board");
    advance(10 * 60_000);
    await expect(app.tokens.get("github.com", "kay/board")).rejects.toThrow("isn't installed");
    expect(await app.canMerge("kay/board")).toBeNull();
  });

  it("judges merging from what the app was granted", async () => {
    const { app, connect, github } = setup(["kay/board"]);
    await connect();
    github.install({
      id: 3,
      account: "kay",
      repositories: ["board"],
      permissions: { contents: "read", pull_requests: "write" },
    });
    expect(await app.canMerge("kay/board")).toBe(false);
  });

  it("shares one connection between boards, each with its own repositories", async () => {
    const { app, connect, make, github } = setup(["kay/work"]);
    await connect();
    github.install({ id: 7, account: "kay", repositories: null });
    const other = make(["kay/home"]);
    expect(other.connected()).toBe("ok");
    expect(await other.tokens.get("github.com", "kay/home")).toMatchObject({ cached: false });
    await expect(other.tokens.get("github.com", "kay/work")).rejects.toThrow("isn't the repository of a project");
    await expect(app.tokens.get("github.com", "kay/home")).rejects.toThrow("isn't the repository of a project");
  });
});

describe("the status", () => {
  it("lists the installations and each of the board's repositories, never the key", async () => {
    const { app, connect, github } = setup(["kay/board", "kay/site", "acme/api"]);
    expect(await app.status()).toEqual({ state: "none" });
    await connect();
    github.install({ id: 7, account: "kay", repositories: ["board"] });
    const status = await app.status();
    expect(status).toMatchObject({
      state: "connected",
      app: { slug: github.app.slug, owner: "kay" },
      installations: [{ account: "kay", repositorySelection: "selected" }],
      repositories: [
        { repository: "acme/api", state: "not_installed", canMerge: false },
        { repository: "kay/board", state: "ok", canMerge: true, message: null },
        { repository: "kay/site", state: "not_installed" },
      ],
      error: null,
    });
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
  });

  it("links to the app's own page, under the organization's address when one owns it", async () => {
    const personal = setup();
    await personal.connect();
    expect(await personal.app.status()).toMatchObject({
      app: { settingsUrl: `https://github.com/settings/apps/${personal.github.app.slug}` },
    });
    const acme = setup(["acme/api"], { owner: "acme", ownerType: "Organization" });
    await acme.connect();
    expect(await acme.app.status()).toMatchObject({
      app: {
        owner: "acme",
        settingsUrl: `https://github.com/organizations/acme/settings/apps/${acme.github.app.slug}`,
      },
    });
  });

  it("reads GitHub afresh for the owner back from installing the app or changing its grant", async () => {
    const { app, connect, github } = setup(["kay/board"]);
    await connect();
    const row = async () => {
      const status = await app.status();
      return status.state === "connected" ? status.repositories[0] : null;
    };
    expect(await row()).toMatchObject({ state: "not_installed" });
    // Back from GitHub at once, inside the half minute a miss is otherwise remembered.
    github.install({ id: 7, account: "kay", repositories: ["board"] });
    expect(await row()).toMatchObject({ state: "ok", canMerge: true });
    // Its grant changed on GitHub, well inside the hour a token is kept: merging goes by the new one too.
    github.uninstall(7);
    github.install({ id: 8, account: "kay", repositories: ["board"], permissions: { contents: "read" } });
    expect(await row()).toMatchObject({ state: "ok", canMerge: false });
    expect(await app.canMerge("kay/board")).toBe(false);
  });

  it("says when the key was sealed with another cookie secret", async () => {
    const { app, secrets } = setup();
    secrets.get = () => ({ state: "unreadable" });
    expect(await app.status()).toEqual({ state: "unreadable" });
    await expect(app.tokens.get("github.com", "kay/board")).rejects.toThrow("cookie secret changed");
  });
});

describe("githubRepositories", () => {
  it("takes the GitHub repositories of the projects", () => {
    expect(
      githubRepositories([
        { repository: "github.com/Kay/Board" },
        { repository: "gitlab.com/kay/board" },
        { repository: null },
        { repository: "github.com/kay/board" },
      ]),
    ).toEqual(["kay/board"]);
  });
});

describe("the routes", () => {
  afterEach(() => vi.restoreAllMocks());

  it("take the owner's browser to GitHub and back, and keep the key to the server", async () => {
    const github = createFakeGithubApp();
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    }
    const h = createTestHarness({ role: "cortex", integrations: { githubFetch: github.fetch } });
    h.services.projects.create({ title: "board", repository: "github.com/kay/board" });
    const browser = await signInBrowser(h);

    // Only the owner's browser.
    expect((await h.request(GITHUB_APP_CONNECT_PATH)).status).toBe(403);
    expect((await h.request(GITHUB_APP_PATH)).status).toBe(403);

    const start = await connectForm(await browser.request(GITHUB_APP_CONNECT_PATH));
    expect(start.action).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=/);
    expect(JSON.parse(start.manifest)).toMatchObject({ redirect_url: "http://127.0.0.1:4317/api/github-app/callback" });

    const forged = await browser.request(`${GITHUB_APP_PATH}/callback?code=${github.issueCode()}&state=forged`);
    expect(forged.status).toBe(302);
    expect(forged.headers.get("location")).toContain("/settings/source-control?github=failed");

    const back = await browser.request(
      `${GITHUB_APP_PATH}/callback?${new URLSearchParams({ code: github.issueCode(), state: stateOf(start) }).toString()}`,
    );
    expect(back.headers.get("location")).toBe(`https://github.com/apps/${github.app.slug}/installations/new`);
    const again = await browser.request(
      `${GITHUB_APP_PATH}/callback?${new URLSearchParams({ code: github.issueCode(), state: stateOf(start) }).toString()}`,
    );
    expect(again.headers.get("location")).toContain("github=failed");
    // A code GitHub no longer takes is told as having taken too long, by the error's reason, not its words (m32).
    const late = await connectForm(await browser.request(GITHUB_APP_CONNECT_PATH));
    const lapsed = await browser.request(
      `${GITHUB_APP_PATH}/callback?${new URLSearchParams({ code: "spent", state: stateOf(late) }).toString()}`,
    );
    expect(lapsed.headers.get("location")).toContain("github=expired");

    github.install({ id: 1, account: "kay", repositories: ["board"] });
    const installed = await browser.request(`${GITHUB_APP_PATH}/installed?installation_id=1&setup_action=install`);
    expect(installed.headers.get("location")).toContain("github=installed");

    const status = (await (await browser.request(GITHUB_APP_PATH)).json()) as GithubStatus;
    expect(status).toMatchObject({
      app: { state: "connected", repositories: [{ repository: "kay/board", state: "ok" }] },
      gh: null,
    });
    expect(h.integrations.gitHostStatuses()).toEqual([
      expect.objectContaining({
        authenticated: true,
        accounts: [expect.objectContaining({ login: `${github.app.slug}[bot]` })],
      }),
    ]);

    // The key: in neither an answer, the log, a dump of the board, nor the database as it is written.
    const key = github.pem.split("\n")[1]!;
    expect(JSON.stringify(status)).not.toContain(key);
    expect(logged.join("\n")).not.toContain(key);
    expect(JSON.stringify(h.services.backup.dump())).not.toContain(key);
    const rows = h.db.prepare("SELECT sealed FROM secrets WHERE name = ?").all(GITHUB_APP_SECRET) as {
      sealed: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sealed).not.toContain(key);

    expect((await browser.request(GITHUB_APP_PATH, { method: "DELETE" })).status).toBe(204);
    expect(((await (await browser.request(GITHUB_APP_PATH)).json()) as GithubStatus).app.state).toBe("none");
  });

  it("go back to the setup guide when connecting started there, by what was kept here", async () => {
    const github = createFakeGithubApp();
    const h = createTestHarness({ role: "cortex", integrations: { githubFetch: github.fetch } });
    const browser = await signInBrowser(h);
    const path = (res: Response) => res.headers.get("location")!.replace("http://127.0.0.1:4317", "");
    const installed = async () => path(await browser.request(`${GITHUB_APP_PATH}/installed?installation_id=1`));
    const connect = async (from: string) => {
      const res = await browser.request(`${GITHUB_APP_CONNECT_PATH}${from}`);
      return { html: await res.clone().text(), state: stateOf(await connectForm(res)) };
    };
    const callback = (code: string, state: string) =>
      browser.request(`${GITHUB_APP_PATH}/callback?${new URLSearchParams({ code, state }).toString()}`);
    const settings = (outcome: string) => `/settings/source-control?github=${outcome}#integrations.github`;

    const { html, state } = await connect("?from=setup");
    expect(html).toContain('href="http://127.0.0.1:4317/setup?step=github"');
    // What went wrong is said there too, and it can be tried again.
    expect(path(await callback("spent", state))).toBe("/setup?step=github&github=expired");
    const again = await connect("?from=setup");
    expect((await callback(github.issueCode(), again.state)).headers.get("location")).toContain("/installations/new");
    expect(await installed()).toBe("/setup?step=github&github=installed");
    // Once: repositories changed on GitHub later are Settings'.
    expect(await installed()).toBe(settings("installed"));

    // On its own, the step still goes back to where it was opened, and through what.
    const own = await connect("?from=setup&via=settings&via=end");
    const step = `/setup?step=github&from=${encodeURIComponent('["settings","end"]')}`;
    expect(own.html).toContain(`href="http://127.0.0.1:4317${step.replace("&", "&#38;")}"`);
    expect(await installed()).toBe(`${step}&github=installed`);
    // With what was picked on Sail's step meanwhile.
    await connect("?from=setup&via=sail&set=assist");
    expect(await installed()).toBe(
      `/setup?step=github&from=${encodeURIComponent('["sail"]')}&set=assist&github=installed`,
    );
    await connect("?from=setup&via=//evil.example&set=evil");
    expect(await installed()).toBe("/setup?step=github&github=installed");

    // Started again from Settings, or from any other page an address names.
    await connect("?from=setup");
    await connect("");
    expect(await installed()).toBe(settings("installed"));
    await connect("?from=//evil.example");
    expect(await installed()).toBe(settings("installed"));
  });

  it("open GitHub from a page with one button, no script and nowhere else for its form to go", async () => {
    const github = createFakeGithubApp();
    const h = createTestHarness({ role: "cortex", integrations: { githubFetch: github.fetch } });
    const browser = await signInBrowser(h);
    const res = await browser.request(GITHUB_APP_CONNECT_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("form-action https://github.com;");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("script-src");
    const html = await res.clone().text();
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("<script");

    // Opening it again is a new start: the first page's button leads nowhere by then.
    const first = await connectForm(res);
    const second = await connectForm(await browser.request(GITHUB_APP_CONNECT_PATH));
    const back = (start: GithubAppStart) =>
      browser.request(
        `${GITHUB_APP_PATH}/callback?${new URLSearchParams({ code: github.issueCode(), state: stateOf(start) }).toString()}`,
      );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await back(first)).headers.get("location")).toContain("github=failed");
    expect((await back(second)).headers.get("location")).toContain("/installations/new");
  });

  it("send a browser that isn't signed in to sign in first, and back to the page", async () => {
    const h = createTestHarness({ role: "cortex" });
    const res = await testBrowser(h).request(GITHUB_APP_CONNECT_PATH, { headers: { accept: "text/html" } });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!, ORIGIN).searchParams.get("returnTo")).toBe(GITHUB_APP_CONNECT_PATH);
  });

  it("aren't there on a machine's runner", async () => {
    const h = createTestHarness({ role: "runner" });
    expect(h.integrations.githubApp).toBeNull();
    expect((await h.request(GITHUB_APP_CONNECT_PATH)).status).toBe(404);
  });
});
