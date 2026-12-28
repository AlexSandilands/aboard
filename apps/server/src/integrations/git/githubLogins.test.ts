import { rmSync } from "node:fs";
import { GITHUB_APP_PATH, type GithubStatus } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { openBoards } from "../../boards/host.ts";
import { createFakeGithub, fakePr } from "../../test/fakeGithub.ts";
import { createFakeGithubApp } from "../../test/fakeGithubApp.ts";
import { createTestHarness, withoutProcesses } from "../../test/harness.ts";
import { ownersTask } from "../../test/tasks.ts";
import { LOCAL_SIGN_IN, OWN_COMPUTER, serverConfig, TEST_SIGN_IN } from "../../test/serverConfig.ts";
import type { FetchFn } from "../t3/t3.ts";
import { GhError, type RunGh } from "./gh.ts";
import type { GitHost } from "./gitHost.ts";
import { GITHUB_BOTS_KEY } from "../../services/access/githubBots.ts";
import { GITHUB_APP_SECRET } from "./githubApp.ts";

// Which login a Cortex reaches GitHub with (ADR 0049): on the user's own computer its `gh` while no app is connected,
// and the app everywhere else. Everything goes through the host the server itself wired (integrations/index.ts).

const PR = { host: "github.com", repo: "kay/board", number: 7 };
const PR_URL = "https://github.com/kay/board/pull/7";
const GH_TOKEN = "bearer fake-credential-github.com";
/** The token of a second account `gh` may be switched to. */
const OTHER_TOKEN = "bearer fake-credential-ana";

type Harness = Parameters<typeof createTestHarness>[0];

/** GitHub, taking both `gh`'s token and the tokens of the app the owner may connect, and saying which came. */
function setup(config: Harness = OWN_COMPUTER, opts: { runGh?: RunGh; rest?: FetchFn } = {}) {
  const gh = createFakeGithub();
  gh.prs.set("kay/board#7", fakePr());
  const api: FetchFn = (url, init) =>
    url.endsWith("/graphql")
      ? gh.fetch(url, init)
      : (opts.rest?.(url, init) ?? Promise.resolve(Response.json({}, { status: 404 })));
  const github = createFakeGithubApp({ owner: "Kay", api });
  const by: string[] = [];
  const githubFetch: FetchFn = (url, init) => {
    const auth = new Headers(init?.headers).get("authorization")?.toLowerCase() ?? "";
    const ofGh = auth === GH_TOKEN || auth === OTHER_TOKEN;
    if (url.endsWith("/graphql")) by.push(ofGh ? (auth === GH_TOKEN ? "gh" : "gh as ana") : "app");
    return ofGh ? api(url, init) : github.fetch(url, init);
  };
  const runGh = vi.fn<RunGh>(opts.runGh ?? gh.runGh);
  const h = createTestHarness({
    role: "cortex",
    ...config,
    integrations: { runGh, githubFetch, log: { warn() {}, info() {} } },
  });
  const project = h.services.projects.create({ title: "Board", repository: "github.com/kay/board" });
  const plan = { phases: [{ title: "Do", steps: [{ title: "It", status: "done" as const }] }] };
  const task = ownersTask(h.services, { title: "Task", projectId: project.id, plan });
  const link = h.services.links.add(task.id, { value: PR_URL }, "test");
  const app = h.integrations.githubApp!;
  const connect = async () => {
    const start = app.start("http://127.0.0.1:4317");
    await app.finish(github.issueCode(), new URL(start.action).searchParams.get("state")!);
    github.install({ id: 1, account: "kay", repositories: ["board"] });
  };
  const snapshot = () => {
    const read = h.services.links.get(link.id);
    return read.kind === "pr" ? read.snapshot : null;
  };
  const refresh = () => h.integrations.refreshLink(link.id);
  // The whole host, of which runs are given a part.
  const host = () => h.integrations.runTools.gitHost("github.com") as GitHost;
  return { gh, github, by, runGh, githubFetch, h, project, task, link, app, connect, snapshot, refresh, host };
}

/** What Settings › Source control & issues › GitHub reads, as the board's own page on this computer asks. */
const read = async ({ h }: { h: { app: Pick<ReturnType<typeof setup>["h"]["app"], "request"> } }) => {
  const res = await h.app.request(
    GITHUB_APP_PATH,
    { headers: { host: "127.0.0.1:4317", "sec-fetch-site": "same-origin" } },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
  return (await res.json()) as GithubStatus;
};

/**
 * A `gh` signed in as `me`, until it is switched to `ana`; `me` stays signed in, as with `gh auth switch`. `failing`:
 * what GitHub answers when gh checks `ana`.
 */
function switchedGh(failing?: string) {
  let ana = false;
  const base = createFakeGithub().runGh;
  const runGh: RunGh = async (args, opts) => {
    if (!ana || args[0] === "--version") return base(args, opts);
    if (args[0] === "auth" && args[1] === "token") return OTHER_TOKEN.replace("bearer ", "");
    if (args[0] === "auth" && args[1] === "status") {
      const accounts = [
        { state: "success", active: false, host: "github.com", login: "me" },
        { state: failing ? "error" : "success", error: failing, active: true, host: "github.com", login: "ana" },
      ];
      return JSON.stringify({ hosts: { "github.com": accounts } });
    }
    if (args[0] === "api" && args[1] === "rate_limit" && failing?.includes("rate limit")) {
      const reset = Math.ceil(Date.now() / 1000) + 1800;
      return JSON.stringify({ resources: { core: { limit: 5000, remaining: 0, reset } } });
    }
    return base(args, opts);
  };
  return { runGh, switchAccount: () => (ana = true) };
}

describe("a Cortex on the user's own computer, with no app connected", () => {
  it("polls, refreshes and merges with gh, as the user", async () => {
    const { h, gh, by, task, link, snapshot, refresh } = setup({ ...OWN_COMPUTER, pollers: true });
    h.integrations.start();
    try {
      await vi.waitFor(() => expect(snapshot()).toMatchObject({ state: "open", canMerge: true }));
    } finally {
      h.integrations.stop();
    }
    await refresh();
    h.services.tasks.move(task.id, { status: "review" }, "test");
    await h.integrations.mergePr(link.id, { action: "merge", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
    expect(h.services.tasks.summary(task.id).status).toBe("done");
    expect(new Set(by)).toEqual(new Set(["gh"]));
  });

  it("judges merging by what the account may do there, for the button and for merge_task_pr", async () => {
    const { h, gh, task, snapshot, refresh } = setup();
    const settings = {
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
      rebaseMergeAllowed: false,
      autoMergeAllowed: true,
    };
    gh.repos.set("kay/board", { ...settings, viewerPermission: "READ" });
    await refresh();
    expect(snapshot()).toMatchObject({ canMerge: false });
    h.services.tasks.update(task.id, { autoMerge: true, autoReview: false }, "user");
    h.services.tasks.move(task.id, { status: "review" }, "test");
    await expect(h.integrations.mergeTaskPr(task.id, {}, "agent")).rejects.toThrow("can't merge it");
    gh.repos.set("kay/board", { ...settings, viewerPermission: "WRITE" });
    await refresh();
    await h.integrations.mergeTaskPr(task.id, {}, "agent");
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
  });

  it("turns auto-merge on, posts and reads reviews, and makes an epic's branch and pull request", async () => {
    const { h, gh, project, task, link, refresh, host } = setup();
    const headOid = "a".repeat(40);
    gh.prs.set("kay/board#7", fakePr({ headRefOid: headOid, mergeStateStatus: "BLOCKED" }));
    await refresh();
    h.services.tasks.move(task.id, { status: "review" }, "test");
    await h.integrations.mergePr(link.id, { action: "auto", method: "squash" });
    await host().postReview(PR, { body: "Looks fine", reviewedSha: headOid, comments: [] });
    expect((await host().reviewThreads(PR)).threads).toEqual([]);

    const epic = h.services.tasks.createEpic({ title: "Cloud", projectId: project.id }, [], "test");
    const delivered = await h.integrations.setEpicDelivery(epic.id, "integration", "user");
    expect(delivered).toMatchObject({ delivery: "integration" });
    expect(gh.branches.get("kay/board")!.has(delivered.integrationBranch!)).toBe(true);
    const opened = await host().ensurePr({
      host: "github.com",
      repo: "kay/board",
      head: delivered.integrationBranch!,
      title: "Cloud",
      body: "The epic",
    });
    expect(opened).toMatchObject({ created: true });
    expect(gh.mutations.map((m) => m.operation)).toEqual([
      "EnableAutoMerge",
      "PostPullRequestReview",
      "CreateRef",
      "CreatePullRequest",
    ]);
  });

  it("reads issues to import and checks, in any repository gh can open", async () => {
    const asked: string[] = [];
    const { host, refresh } = setup(OWN_COMPUTER, {
      rest: (url) => {
        asked.push(new URL(url).pathname);
        if (url.includes("/check-runs")) return Promise.resolve(Response.json({ total_count: 0, check_runs: [] }));
        if (url.includes("/status")) return Promise.resolve(Response.json({ state: "success", statuses: [] }));
        return Promise.resolve(
          Response.json({
            number: 12,
            html_url: "https://github.com/ana/elsewhere/issues/12",
            title: "Crash on start",
            body: "It crashes",
            state: "open",
            user: { login: "ana" },
            labels: [],
          }),
        );
      },
    });
    await refresh();
    // Not a project's repository, which the app would refuse.
    expect(await host().getIssue({ host: "github.com", repo: "ana/elsewhere", number: 12 })).toMatchObject({
      title: "Crash on start",
    });
    expect(await host().listChecks(PR, "head-1")).toEqual([]);
    expect(asked[0]).toBe("/repos/ana/elsewhere/issues/12");
  });

  it("says how to fix a gh that is missing or signed out, and that an app is another way", async () => {
    const missing = setup(OWN_COMPUTER, { runGh: () => Promise.reject(new GhError("gh CLI not found", true)) });
    await expect(missing.refresh()).rejects.toThrow(/not installed on this computer.*connect a GitHub App/);
    const signedOut = setup(OWN_COMPUTER, {
      runGh: (args) =>
        args[0] === "--version" ? Promise.resolve("gh version 2.96.0") : Promise.resolve(JSON.stringify({ hosts: {} })),
    });
    await expect(signedOut.refresh()).rejects.toThrow(/not signed in to github\.com.*gh auth login.*GitHub App/);
    expect(signedOut.h.integrations.reachesRepository("github.com/kay/board")).toBe(false);
  });
});

describe("changing the login while the server runs", () => {
  it("goes over to the app once it is connected, and back to gh once it is not", async () => {
    const { h, by, app, connect, refresh, runGh } = setup();
    await refresh();
    expect(by.splice(0)).toContain("gh");
    expect(h.integrations.reachesRepository("github.com/kay/board")).toBe(true);
    await connect();
    await refresh();
    expect(new Set(by.splice(0))).toEqual(new Set(["app"]));
    app.disconnect();
    runGh.mockClear();
    await refresh();
    expect(new Set(by.splice(0))).toEqual(new Set(["gh"]));
    // The token from before the app was connected isn't used again: the account may be another by now.
    expect(runGh.mock.calls.filter(([args]) => args[1] === "token")).toHaveLength(1);
  });

  it("doesn't hold one login to a limit the other used up", async () => {
    let limited = true;
    const reset = Math.ceil(Date.now() / 1000) + 1800;
    const { connect, refresh, host } = setup(OWN_COMPUTER, {
      rest: () =>
        Promise.resolve(
          limited
            ? Response.json(
                { message: "API rate limit exceeded" },
                { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
              )
            : Response.json({ number: 12, html_url: PR_URL, title: "Crash", state: "open", labels: [] }),
        ),
    });
    await refresh();
    const issue = { host: "github.com", repo: "kay/board", number: 12 };
    await expect(host().getIssue(issue)).rejects.toThrow(/rate limit/i);
    limited = false;
    await expect(host().getIssue(issue)).rejects.toThrow(/rate limit/i);
    await connect();
    expect(await host().getIssue(issue)).toMatchObject({ title: "Crash" });
  });

  it("names the account the board posts under: gh's, and the app's owner once one is connected", async () => {
    const { host, connect, app } = setup();
    expect(await host().ownAccounts("github.com")).toEqual(["me"]);
    expect(await host().ownAccounts("GitHub.com")).toEqual(["me"]);
    expect(await host().ownAccounts("ghe.acme.dev")).toEqual([]);
    await connect();
    expect(await host().ownAccounts("github.com")).toEqual([app.botLogin()!.toLowerCase(), "kay"]);
  });

  it("goes over to the account gh was switched to as soon as Settings shows it", async () => {
    const { runGh, switchAccount } = switchedGh();
    const s = setup(OWN_COMPUTER, { runGh });
    const headOid = "a".repeat(40);
    s.gh.prs.set("kay/board#7", fakePr({ headRefOid: headOid }));
    await s.refresh();
    expect(new Set(s.by.splice(0))).toEqual(new Set(["gh"]));
    switchAccount();
    expect((await read(s)).gh?.accounts).toMatchObject([{ host: "github.com", login: "ana" }]);
    await s.host().postReview(PR, { body: "Looks fine", reviewedSha: headOid, comments: [] });
    expect(s.gh.mutations.map((m) => m.operation)).toEqual(["PostPullRequestReview"]);
    expect(new Set(s.by)).toEqual(new Set(["gh as ana"]));
  });

  it("doesn't hold the account gh was switched to to the limit the other used up", async () => {
    const { runGh, switchAccount } = switchedGh();
    const reset = Math.ceil(Date.now() / 1000) + 1800;
    const usedUp = { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } };
    const s = setup(OWN_COMPUTER, {
      runGh,
      rest: (_url, init) =>
        Promise.resolve(
          new Headers(init?.headers).get("authorization") === GH_TOKEN
            ? Response.json({ message: "API rate limit exceeded" }, usedUp)
            : Response.json({ number: 12, html_url: PR_URL, title: "Crash", state: "open", labels: [] }),
        ),
    });
    await s.refresh();
    const issue = { host: "github.com", repo: "kay/board", number: 12 };
    await expect(s.host().getIssue(issue)).rejects.toThrow(/rate limit/i);
    switchAccount();
    await read(s);
    expect(await s.host().getIssue(issue)).toMatchObject({ title: "Crash" });
  });

  it("goes over to an account that is out of requests while the one before still works", async () => {
    const { runGh, switchAccount } = switchedGh("HTTP 403: API rate limit exceeded");
    const s = setup(OWN_COMPUTER, { runGh });
    const headOid = "a".repeat(40);
    s.gh.prs.set("kay/board#7", fakePr({ headRefOid: headOid }));
    await s.refresh();
    s.by.splice(0);
    switchAccount();
    expect((await read(s)).gh?.accounts).toMatchObject([{ login: "ana", rateLimit: { resource: "core" } }]);
    // `core` is what ran out: a review spends GraphQL's own limit.
    await s.host().postReview(PR, { body: "Looks fine", reviewedSha: headOid, comments: [] });
    expect(new Set(s.by)).toEqual(new Set(["gh as ana"]));
  });

  it("refuses a write once gh is switched to an expired account, rather than post as the one before", async () => {
    const { runGh, switchAccount } = switchedGh("HTTP 401: Bad credentials");
    const s = setup(OWN_COMPUTER, { runGh });
    await s.refresh();
    s.by.splice(0);
    switchAccount();
    expect((await read(s)).gh).toMatchObject({ authenticated: false, accounts: [{ login: "ana" }] });
    const review = { body: "Looks fine", reviewedSha: "a".repeat(40), comments: [] };
    await expect(s.host().postReview(PR, review)).rejects.toThrow(/not signed in to github\.com/);
    expect(s.by).toEqual([]);
  });

  it("goes over on every board of the server once one of them sees the switch", async () => {
    const { runGh, switchAccount } = switchedGh();
    const s = setup(OWN_COMPUTER, { runGh });
    const headOid = "a".repeat(40);
    s.gh.prs.set("kay/board#7", fakePr({ headRefOid: headOid }));
    // The port `read` asks at; nothing listens on it.
    const config = serverConfig({ ...OWN_COMPUTER, port: 4317 });
    const none = () => new Response(null, { status: 503 });
    const boards = openBoards({
      config,
      overrides: withoutProcesses({ runGh, githubFetch: s.githubFetch, log: { warn() {}, info() {} } }),
      app: (ctx) => {
        const app = createApp(ctx);
        return (request, env) => app.fetch(request, env);
      },
      closedApp: () => none,
    });
    try {
      await boards.create({ name: "Work", color: 200 });
      const [one, other] = boards.contexts();
      const post = () =>
        (other!.integrations.runTools.gitHost("github.com") as GitHost).postReview(PR, {
          body: "Looks fine",
          reviewedSha: headOid,
          comments: [],
        });
      await post();
      expect(new Set(s.by.splice(0))).toEqual(new Set(["gh"]));
      switchAccount();
      expect((await read({ h: { app: createApp(one!) } })).gh?.accounts).toMatchObject([{ login: "ana" }]);
      await post();
      expect(new Set(s.by)).toEqual(new Set(["gh as ana"]));
    } finally {
      boards.close();
      rmSync(config.homeDir, { recursive: true, force: true });
    }
  });

  it("uses gh while the app that is connected can't be read", async () => {
    const { h, by, app, connect, refresh } = setup();
    await connect();
    // As a new cookie secret leaves it: sealed with one the server no longer has.
    h.services.serverSecrets.set(GITHUB_APP_SECRET, "not an app");
    expect(app.connected()).toBe("unreadable");
    await refresh();
    expect(new Set(by)).toEqual(new Set(["gh"]));
  });

  it("still takes a disconnected app's posts for Sail's, and no person's of the same name", async () => {
    const { gh, github, app, connect, refresh, snapshot } = setup();
    const post = (id: number, author: { __typename: string; login: string }) => ({
      databaseId: id,
      state: "COMMENTED",
      submittedAt: "2026-12-15T10:00:00Z",
      authorAssociation: "NONE",
      viewerDidAuthor: false,
      author,
      body: "Looks fine",
      commit: { oid: "head-1" },
    });
    const reviews = [
      post(1, { __typename: "Bot", login: github.app.slug }),
      post(2, { __typename: "User", login: github.app.slug }),
      post(3, { __typename: "Bot", login: "another-app" }),
    ];
    gh.prs.set("kay/board#7", fakePr({ reviews: { nodes: reviews } }));
    const own = () => snapshot()!.reviews!.map((r) => [r.id, r.own]);
    await refresh();
    expect(own()).toEqual([
      [1, false],
      [2, false],
      [3, false],
    ]);
    await connect();
    app.disconnect();
    await refresh();
    expect(own()).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ]);
    expect(app.bots()).toEqual([github.app.slug]);
  });

  it("knows the bot of an app an older version connected, once its key can't be read", async () => {
    const { h, github, app, connect, refresh } = setup();
    await connect();
    // That version kept no bots.
    h.db.prepare("DELETE FROM settings WHERE key = ?").run(GITHUB_BOTS_KEY);
    expect(app.bots()).toEqual([]);
    await refresh();
    h.services.serverSecrets.set(GITHUB_APP_SECRET, "not an app");
    app.disconnect();
    expect(app.bots()).toEqual([github.app.slug]);
  });
});

describe("what Settings reads of the login", () => {
  /** A `gh` that lists these hosts, with what `gh api rate_limit` prints. */
  const ghWith =
    (hosts: object, rateLimit?: string): RunGh =>
    (args) => {
      if (args[0] === "--version") return Promise.resolve("gh version 2.96.0 (2026-10-01)");
      if (args[0] === "auth" && args[1] === "status") return Promise.resolve(JSON.stringify({ hosts }));
      if (args[0] === "api" && args[1] === "rate_limit" && rateLimit) return Promise.resolve(rateLimit);
      return Promise.reject(new GhError(`unexpected gh ${args.join(" ")}`, false));
    };
  it("names gh's account, before and while an app is connected", async () => {
    const s = setup();
    const gh = { available: true, authenticated: true, accounts: [{ host: "github.com", authenticated: true }] };
    expect(await read(s)).toMatchObject({ app: { state: "none" }, gh });
    await s.connect();
    expect(await read(s)).toMatchObject({ app: { state: "connected" }, gh });
  });

  it("says when gh is missing, signed out or out of requests, reading it again each time", async () => {
    let runGh: RunGh = () => Promise.reject(new GhError("gh CLI not found", true));
    const s = setup(OWN_COMPUTER, { runGh: (args, opts) => runGh(args, opts) });
    expect((await read(s)).gh).toMatchObject({ available: false, authenticated: false, accounts: [] });
    runGh = ghWith({});
    expect((await read(s)).gh).toMatchObject({ available: true, authenticated: false, accounts: [] });
    const reset = Math.ceil(Date.now() / 1000) + 1800;
    runGh = ghWith(
      {
        "github.com": [
          {
            state: "error",
            error: "HTTP 403: API rate limit exceeded",
            active: true,
            host: "github.com",
            login: "kay",
          },
        ],
      },
      JSON.stringify({ resources: { core: { limit: 5000, remaining: 0, reset } } }),
    );
    expect((await read(s)).gh).toMatchObject({
      authenticated: true,
      accounts: [{ host: "github.com", login: "kay", rateLimit: { resource: "core" } }],
    });
  });

  it("has no gh to tell of on a server that never runs it", async () => {
    const s = setup({ signIn: LOCAL_SIGN_IN, localRunner: null });
    expect((await read(s)).gh).toBeNull();
    expect(s.runGh).not.toHaveBeenCalled();
  });
});

describe("a Cortex anywhere else", () => {
  it.each([
    ["in the cloud", { signIn: TEST_SIGN_IN }],
    ["in the cloud, with a runner beside it", { ...OWN_COMPUTER, signIn: TEST_SIGN_IN }],
    ["on this computer, with its runner switched off", { signIn: LOCAL_SIGN_IN, localRunner: null }],
  ] satisfies [string, Harness][])("never runs gh %s", async (_, config) => {
    const { h, runGh, refresh, connect, by, app } = setup({ ...config, pollers: true });
    h.integrations.start();
    await expect(refresh()).rejects.toThrow("GitHub isn't connected to this server");
    await connect();
    await refresh();
    app.disconnect();
    await expect(refresh()).rejects.toThrow("GitHub isn't connected to this server");
    h.integrations.stop();
    expect(new Set(by)).toEqual(new Set(["app"]));
    expect(runGh).not.toHaveBeenCalled();
  });
});
