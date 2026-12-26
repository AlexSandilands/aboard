import { readFileSync } from "node:fs";
import {
  clockTime,
  GITHUB_HOST,
  prFixedReply,
  prReviewHeader,
  type AppSettings,
  type PrSnapshot,
  type TaskLink,
  type TaskStatus,
  type TargetFields,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import { createFakeGithub, createGithubStack, fakePr, type FakePr } from "../../test/fakeGithub.ts";
import { defaultSettings } from "../../test/fixtures.ts";
import { GhError, type RunGh } from "./gh.ts";
import { isTransientHostError, rateLimitOf, StaleBaseError, StaleReviewError, type PrBase } from "./gitHost.ts";
import { GithubApiError } from "./githubApi.ts";
import { mapPrSnapshot } from "./githubSnapshot.ts";
import { MergeTargetError } from "./prMerge.ts";
import { createGithubHost } from "./githubHost.ts";
import type { PrPollerServices } from "./prPoller.ts";
import type { FetchFn } from "../t3/t3.ts";
import type { LinkSnapshot, TasksService } from "../../services/types.ts";

/** The services the poller and the merges read. */
type GithubServices = PrPollerServices & { tasks: Pick<TasksService, "summary"> };

const rollup = (...nodes: Array<Record<string, unknown>>) => ({
  nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }],
});

const checkRun = (status: string, conclusion: string) => ({ __typename: "CheckRun", name: "ci", status, conclusion });

/** The squash message for fakePr's PR #7: its title and one commit with no body. */
const defaultMessage = { commitHeadline: "Add poller (#7)", commitBody: "" };

const CLAUDE = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
/** Two commits with the same trailer and the base merged in between, as a task PR into an epic's branch has. */
const stackedCommits = [
  { headline: "feat(web): add a thing", body: `Why it is needed.\n\n${CLAUDE}` },
  { headline: "Merge branch 'epic/3-checkout' into feat/thing", merge: true },
  { headline: "fix(web): review findings", body: CLAUDE },
];
const stackedMessage = {
  commitHeadline: "Add poller (#7)",
  commitBody: `- feat(web): add a thing\n- fix(web): review findings\n\n${CLAUDE}`,
};

const repo = {
  squashMergeAllowed: true,
  mergeCommitAllowed: true,
  rebaseMergeAllowed: false,
  autoMergeAllowed: true,
  viewerPermission: "WRITE",
};

describe("GitHub's hosts", () => {
  it("knows GitHub hosts, and others once gh is signed in to them", async () => {
    expect(GITHUB_HOST.claimsHost("github.com")).toBe(true);
    expect(GITHUB_HOST.claimsHost("example.ghe.com")).toBe(true);
    expect(GITHUB_HOST.claimsHost("github.example.com")).toBe(true);
    expect(GITHUB_HOST.claimsHost("code.acme.com")).toBe(false);
    expect(GITHUB_HOST.claimsHost("mygithub.com")).toBe(false);
    const gh = createFakeGithub({ hosts: ["code.acme.com"] });
    const { host } = createGithubStack({ services: () => fakeServices([]).services, runGh: gh.runGh });
    expect(host.claims("code.acme.com")).toBe(false);
    await host.checkStatus();
    expect(host.claims("code.acme.com")).toBe(true);
  });
});

type PrLink = Extract<TaskLink, { kind: "pr" }>;

function prLink(id: string, url: string, ref: PrLink["ref"]): PrLink {
  return {
    id,
    taskId: "t1",
    kind: "pr",
    url,
    label: null,
    syncedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    ref,
    snapshot: null,
  };
}

const ghLink = (id: string, number: number, host = "github.com", repoName = "o/r") =>
  prLink(id, `https://${host}/${repoName}/pull/${number}`, { host, repo: repoName, number });

function fakeServices(
  links: TaskLink[],
  settings: Partial<AppSettings> = {},
  taskStatus: TaskStatus = "review",
  target: TargetFields = {},
) {
  const snapshots = new Map<string, LinkSnapshot | null>();
  const services: GithubServices = {
    links: {
      listByKind: (kind) => links.filter((l) => l.kind === kind),
      get: (id) => {
        const link = links.find((l) => l.id === id);
        if (!link) throw new AppError("NOT_FOUND", id);
        return link;
      },
      readStamp: () => new Date().toISOString(),
      setSnapshot: (id, snapshot) => void snapshots.set(id, snapshot),
    },
    tasks: { summary: () => ({ status: taskStatus, ...target }) as ReturnType<GithubServices["tasks"]["summary"]> },
    settings: {
      get: () => ({ ...defaultSettings, ...settings }),
    },
  };
  return { services, snapshots };
}

const silentLog = () => {
  const warnings: string[] = [];
  return { warnings, log: { warn: (msg: string) => void warnings.push(msg) } };
};

function setup(
  links: TaskLink[],
  opts: { settings?: Partial<AppSettings>; hosts?: string[]; status?: TaskStatus; target?: TargetFields } = {},
) {
  const gh = createFakeGithub(opts.hosts ? { hosts: opts.hosts } : {});
  const { services, snapshots } = fakeServices(links, opts.settings, opts.status, opts.target);
  const { log, warnings } = silentLog();
  const github = createGithubStack({ services: () => services, runGh: gh.runGh, fetch: gh.fetch, log });
  return { gh, github, snapshots, warnings };
}

describe("github poller", () => {
  it("batches PRs per host and repo, and leaves non-GitHub hosts alone", async () => {
    const links = [
      ...Array.from({ length: 30 }, (_, i) => ghLink(`l${i}`, i + 1)),
      ghLink("other", 5, "github.com", "o/other"),
      ghLink("ghe", 3, "ghe.example.com", "team/svc"),
      ghLink("random", 2, "example.com", "a/b"),
      prLink("ado", "https://dev.azure.com/x/_git/y/pullrequest/5", null),
    ];
    const { gh, github, snapshots } = setup(links, { hosts: ["github.com", "ghe.example.com"] });
    for (let n = 1; n <= 30; n++) gh.prs.set(`o/r#${n}`, fakePr({ title: `PR ${n}`, number: n }));
    gh.prs.set("o/other#5", fakePr({ title: "Other" }));
    gh.prs.set("team/svc#3", fakePr({ title: "Enterprise" }));
    await github.pollAll();
    expect(snapshots.size).toBe(32);
    expect(snapshots.get("l0")).toMatchObject({ title: "PR 1", checks: "passing", reviewDecision: "approved" });
    expect(snapshots.get("ghe")).toMatchObject({ title: "Enterprise", canMerge: true });
    expect(snapshots.has("random")).toBe(false);
    expect(snapshots.has("ado")).toBe(false);
    // 30 PRs in o/r is two batches of at most 25.
    expect(gh.requests.map((r) => [r.url, r.variables.name, Object.keys(r.variables).length - 2])).toEqual(
      expect.arrayContaining([
        ["https://api.github.com/graphql", "r", 25],
        ["https://api.github.com/graphql", "r", 5],
        ["https://api.github.com/graphql", "other", 1],
        ["https://ghe.example.com/api/graphql", "svc", 1],
      ]),
    );
    expect(gh.requests).toHaveLength(4);
    expect(github.status()).toEqual({
      kind: "github",
      available: true,
      version: "2.96.0",
      authenticated: true,
      error: null,
      accounts: [
        { host: "github.com", login: "me", authenticated: true },
        { host: "ghe.example.com", login: "me", authenticated: true },
      ],
    });
  });

  it("reads when the branch a PR merged into has merged into the default branch since", async () => {
    const links = [1, 2, 3, 4, 5, 6].map((n) => ghLink(`l${n}`, n));
    const { gh, github, snapshots } = setup(links, { target: { integrationBranch: "epic/3-x" } });
    gh.prs.set("o/r#6", fakePr({ state: "MERGED", baseRefName: "epic/9-other", mergedAt: "2026-10-02T10:00:00Z" }));
    gh.prs.set(
      "o/r#95",
      fakePr({ state: "MERGED", baseRefName: "main", headRefName: "epic/9-other", mergedAt: "2026-10-03T10:00:00Z" }),
    );
    const merged = (baseRefName: string, mergedAt: string, over = {}) =>
      fakePr({ state: "MERGED", baseRefName, mergedAt, ...over });
    gh.prs.set("o/r#1", merged("develop", "2026-10-02T10:00:00Z"));
    gh.prs.set("o/r#2", merged("develop", "2026-10-06T10:00:00Z"));
    gh.prs.set("o/r#3", merged("main", "2026-10-02T10:00:00Z"));
    gh.prs.set("o/r#4", merged("epic/3-x", "2026-10-02T10:00:00Z"));
    gh.prs.set("o/r#5", merged("release", "2026-10-02T10:00:00Z"));
    // develop went into main between the two; release only into develop, and a fork's branch of that name into main.
    gh.prs.set("o/r#90", merged("main", "2026-10-01T10:00:00Z", { headRefName: "develop" }));
    gh.prs.set("o/r#91", merged("main", "2026-10-04T10:00:00Z", { headRefName: "develop" }));
    gh.prs.set("o/r#92", merged("main", "2026-10-05T10:00:00Z", { headRefName: "develop" }));
    gh.prs.set("o/r#93", merged("develop", "2026-10-05T10:00:00Z", { headRefName: "release" }));
    gh.prs.set("o/r#94", merged("main", "2026-10-05T10:00:00Z", { headRefName: "release", isCrossRepository: true }));
    await github.pollAll();
    const reached = (id: string) => (snapshots.get(id) as PrSnapshot).reachedDefaultAt;
    expect(links.map((l) => reached(l.id))).toEqual([
      "2026-10-04T10:00:00Z",
      undefined,
      undefined,
      undefined,
      undefined,
      "2026-10-03T10:00:00Z",
    ]);
    // One question a branch, none for the default branch or the task's own epic's: another `epic/` name is a branch like
    // any other.
    const asked = gh.requests.filter((r) => r.operation === "BranchMerges").map((r) => r.variables.head);
    expect(asked).toHaveLength(3);
    expect(new Set(asked)).toEqual(new Set(["develop", "release", "epic/9-other"]));
  });

  it("asks it too of a branch that existed before the task's epic took it, which is released more than once", async () => {
    const target = { integrationBranch: "develop", integrationBranchAdopted: true };
    const { gh, github, snapshots } = setup([ghLink("l1", 1)], { target });
    gh.prs.set("o/r#1", fakePr({ state: "MERGED", baseRefName: "develop", mergedAt: "2026-10-02T10:00:00Z" }));
    const release = { state: "MERGED" as const, baseRefName: "main", headRefName: "develop" };
    gh.prs.set("o/r#90", fakePr({ ...release, mergedAt: "2026-10-04T10:00:00Z" }));
    await github.pollAll();
    expect(snapshots.get("l1")).toMatchObject({ reachedDefaultAt: "2026-10-04T10:00:00Z" });
  });

  it("says when a closed PR's base branch is gone", async () => {
    const { gh, github, snapshots } = setup([ghLink("l1", 1), ghLink("l2", 2)]);
    gh.prs.set("o/r#1", fakePr({ state: "CLOSED", baseRefName: "develop", baseDeleted: true }));
    gh.prs.set("o/r#2", fakePr({ state: "CLOSED", baseRefName: "develop" }));
    await github.pollAll();
    expect(snapshots.get("l1")).toMatchObject({ baseRef: "develop", baseRefGone: true });
    expect(snapshots.get("l2")).not.toHaveProperty("baseRefGone");
  });

  it("skips GitHub hosts gh isn't signed in to", async () => {
    const { gh, github, snapshots } = setup([ghLink("l1", 1), ghLink("ghe", 3, "ghe.example.com", "team/svc")]);
    gh.prs.set("o/r#1", fakePr());
    gh.prs.set("team/svc#3", fakePr());
    await github.pollAll();
    expect([...snapshots.keys()]).toEqual(["l1"]);
  });

  it("skips when polling is disabled or gh is signed out everywhere", async () => {
    const off = setup([ghLink("l1", 1)], { settings: { githubPolling: false } });
    await off.github.pollAll();
    expect(off.gh.requests).toEqual([]);

    const none = setup([ghLink("l1", 1)], { hosts: [] });
    await none.github.pollAll();
    expect(none.gh.requests).toEqual([]);
    expect(none.github.status()).toMatchObject({ available: true, authenticated: false, accounts: [] });
  });

  it("falls back to `gh auth status` when gh is too old for --json, trusting it for github.com only", async () => {
    const gh = createFakeGithub();
    gh.prs.set("o/r#1", fakePr());
    gh.prs.set("team/svc#3", fakePr());
    const runGh: RunGh = async (args, opts) => {
      if (args.includes("--json")) throw new GhError("unknown flag: --json", false);
      return gh.runGh(args, opts);
    };
    const links = [ghLink("l1", 1), ghLink("ghe", 3, "github.evil.example", "team/svc")];
    const { services, snapshots } = fakeServices(links);
    const github = createGithubStack({ services: () => services, runGh, fetch: gh.fetch });
    expect(await github.checkStatus()).toEqual({
      kind: "github",
      available: true,
      version: "2.96.0",
      authenticated: true,
      error: null,
      accounts: [],
    });
    await github.pollAll();
    expect([...snapshots.keys()]).toEqual(["l1"]);
    expect(gh.requests.map((r) => r.url)).toEqual(["https://api.github.com/graphql"]);
    await expect(github.refresh(links[1]!)).rejects.toThrow(/not signed in to github\.evil\.example/);
    expect(github.holdsTasks("github.com")).toBe(true);
    expect(github.holdsTasks("github.evil.example")).toBe(false);
  });

  it("holds tasks back only for github.com and polled hosts", async () => {
    const { github } = setup([], { hosts: ["github.com", "ghe.example.com"] });
    expect(github.holdsTasks("github.com")).toBe(true);
    expect(github.holdsTasks("ghe.example.com")).toBe(false);
    await github.checkStatus();
    expect(github.holdsTasks("GHE.example.com")).toBe(true);
    expect(github.holdsTasks("github.other.com")).toBe(false);
    expect(github.holdsTasks("example.com")).toBe(false);
  });

  it("reads signed-in hosts from gh's output when it exits non-zero", async () => {
    const stdout = JSON.stringify({
      hosts: {
        "github.com": [{ state: "success", active: true, host: "github.com", login: "me" }],
        "ghe.example.com": [{ state: "error", active: true, host: "ghe.example.com", login: "me" }],
      },
    });
    const runGh: RunGh = async (args) => {
      if (args.includes("--json")) throw new GhError("token is invalid", false, stdout);
      return "ok";
    };
    const { services } = fakeServices([]);
    const github = createGithubStack({ services: () => services, runGh });
    expect(await github.checkStatus()).toMatchObject({
      authenticated: true,
      accounts: [
        { host: "github.com", authenticated: true },
        { host: "ghe.example.com", authenticated: false },
      ],
    });
  });

  it("reports gh missing", async () => {
    const { services } = fakeServices([]);
    const github = createGithubStack({
      services: () => services,
      runGh: async () => {
        throw new GhError("gh CLI not found", true);
      },
    });
    expect(await github.checkStatus()).toEqual({
      kind: "github",
      available: false,
      version: null,
      authenticated: false,
      error: "gh CLI not found",
      accounts: [],
    });
  });

  it("logs a missing PR once and stores the others in its batch", async () => {
    const { gh, github, snapshots, warnings } = setup([ghLink("bad", 404), ghLink("good", 2)]);
    gh.prs.set("o/r#2", fakePr());
    await github.pollAll();
    await github.pollAll();
    expect(snapshots.has("good")).toBe(true);
    expect(snapshots.has("bad")).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Could not resolve to a PullRequest with the number of 404");
  });

  it("stops polling a rate-limited host for the rest of the poll", async () => {
    // Six repos, six batches: the four in flight at once fail, the last two never go out.
    const links = ["a", "b", "c", "d", "e", "f"].map((r) => ghLink(r, 1, "github.com", `o/${r}`));
    const { services, snapshots } = fakeServices(links);
    const gh = createFakeGithub();
    let calls = 0;
    const { log, warnings } = silentLog();
    const github = createGithubStack({
      services: () => services,
      runGh: gh.runGh,
      fetch: async () => {
        calls += 1;
        return new Response("", { status: 429 });
      },
      log,
    });
    await github.pollAll();
    expect(calls).toBe(4);
    expect(snapshots.size).toBe(0);
    expect(warnings).toEqual(["[github] github.com: GitHub API rate limit reached on github.com"]);
  });

  it("polls only hot PRs while the poll's GitHub allowance runs low, and says so once", async () => {
    const links: TaskLink[] = [ghLink("hot", 1), ghLink("warm", 2)];
    const { services, snapshots } = fakeServices(links);
    const gh = createFakeGithub();
    gh.prs.set("o/r#1", fakePr({ number: 1 }));
    gh.prs.set("o/r#2", fakePr({ number: 2 }));
    let remaining = 4000;
    const reset = String(Math.ceil(Date.now() / 1000) + 1800);
    const fetch: FetchFn = async (url, init) => {
      const answer = await gh.fetch(url, init);
      const headers = new Headers(answer.headers);
      headers.set("x-ratelimit-limit", "5000");
      headers.set("x-ratelimit-remaining", String(remaining));
      headers.set("x-ratelimit-reset", reset);
      headers.set("x-ratelimit-resource", "graphql");
      return new Response(await answer.text(), { status: answer.status, headers });
    };
    const { log, warnings } = silentLog();
    const github = createGithubStack({ services: () => services, runGh: gh.runGh, fetch, log });
    await github.pollAll();
    // The warm PR: read an hour ago, nothing going on since.
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    const warm = links[1] as PrLink;
    const read = snapshots.get("warm") as PrSnapshot;
    links[1] = { ...warm, syncedAt: old, snapshot: { ...read, updatedAt: old, checks: "passing" } };
    remaining = 100;
    await github.pollAll();
    snapshots.clear();
    await github.pollAll();
    expect([...snapshots.keys()]).toEqual(["hot"]);
    expect(warnings).toEqual(["[github] github.com: API limit running low: polling only active PRs until it resets"]);

    remaining = 4000;
    await github.pollAll();
    snapshots.clear();
    await github.pollAll();
    expect([...snapshots.keys()].sort()).toEqual(["hot", "warm"]);
  });

  it("refresh fetches one PR and ignores links that aren't GitHub PRs", async () => {
    const link = ghLink("l1", 7);
    const { gh, github, snapshots } = setup([link], { settings: { githubPolling: false } });
    gh.prs.set("o/r#7", fakePr({ title: "PR 7" }));
    expect(await github.refresh(link)).toBe(true);
    expect(snapshots.get("l1")).toMatchObject({ title: "PR 7" });
    expect(await github.refresh(prLink("ado", "https://dev.azure.com/x/pullrequest/1", null))).toBe(false);
    expect(await github.refresh(ghLink("random", 1, "example.com"))).toBe(false);
  });

  it("refresh reports a host gh isn't signed in to, and GitHub's errors", async () => {
    const { github } = setup([]);
    await expect(github.refresh(ghLink("ghe", 1, "github.example.com"))).rejects.toThrow(
      /not signed in to github\.example\.com.*gh auth login --hostname github\.example\.com/,
    );
    await expect(github.refresh(ghLink("l1", 404))).rejects.toThrow(
      /Could not fetch PR: Could not resolve to a Repository/,
    );
  });

  it("asks gh again before refusing an action on a status that said signed out", async () => {
    const link = ghLink("l1", 7);
    const gh = createFakeGithub();
    gh.prs.set("o/r#7", fakePr({ title: "PR 7" }));
    // The first check ran while the token was bad (or the answer was otherwise wrong); the next one succeeds.
    let signedOut = true;
    let authChecks = 0;
    const runGh: RunGh = async (args, opts) => {
      if (args[0] === "auth" && args[1] === "status") {
        authChecks++;
        if (signedOut) {
          const hosts = {
            "github.com": [{ state: "error", active: true, login: "me", error: "HTTP 401: Bad credentials" }],
          };
          throw new GhError("exit status 1", false, JSON.stringify({ hosts }));
        }
      }
      return gh.runGh(args, opts);
    };
    const { services, snapshots } = fakeServices([link], { githubPolling: false });
    const github = createGithubStack({ services: () => services, runGh, fetch: gh.fetch, log: silentLog().log });
    expect((await github.checkStatus()).authenticated).toBe(false);

    await expect(github.refresh(link)).rejects.toThrow(/not signed in to github\.com.*gh auth login/);
    expect(authChecks).toBe(2);

    signedOut = false;
    expect(await github.refresh(link)).toBe(true);
    expect(authChecks).toBe(3);
    expect(snapshots.get("l1")).toMatchObject({ title: "PR 7" });

    // A status read for this very action isn't read a second time.
    signedOut = true;
    authChecks = 0;
    const fresh = createGithubStack({ services: () => services, runGh, fetch: gh.fetch, log: silentLog().log });
    await expect(fresh.refresh(link)).rejects.toThrow(/not signed in to github\.com/);
    expect(authChecks).toBe(1);
  });

  /** gh signed in, but `gh auth status` can't check the login because `resource`'s limit is used up. */
  function rateLimited(resource: "core" | "graphql") {
    const gh = createFakeGithub();
    gh.prs.set("o/r#1", fakePr());
    const resetAt = new Date(Math.ceil(Date.now() / 1000 + 1800) * 1000).toISOString();
    const ran: string[][] = [];
    const runGh: RunGh = async (args, opts) => {
      ran.push(args);
      if (args[0] === "auth" && args[1] === "status") {
        const authStatus = readFileSync(
          new URL("../fixtures/gh/auth-status-rate-limited.json", import.meta.url),
          "utf8",
        );
        throw new GhError("exit status 1", false, authStatus);
      }
      if (args[0] === "api" && args[1] === "rate_limit") {
        const reset = Date.parse(resetAt) / 1000;
        return JSON.stringify({ resources: { [resource]: { limit: 5000, used: 5000, remaining: 0, reset } } });
      }
      return gh.runGh(args, opts);
    };
    const { services } = fakeServices([ghLink("l1", 1)]);
    const github = createGithubStack({ services: () => services, runGh, fetch: gh.fetch });
    const refusal = `GitHub API rate limit reached on github.com, resets at ${clockTime(resetAt)}`;
    return { gh, github, resetAt, ran, refusal };
  }
  const pr1 = { host: "github.com", repo: "o/r", number: 1 };
  const milestone1 = { host: "github.com", repo: "o/r", number: 1 };

  it("says the rate limit ran out, not that gh is signed out, and refuses only what spends it", async () => {
    const { gh, github, resetAt, refusal } = rateLimited("core");
    expect(await github.checkStatus()).toMatchObject({
      authenticated: true,
      error: null,
      accounts: [{ host: "github.com", login: "octo", authenticated: true, rateLimit: { resource: "core", resetAt } }],
    });
    // REST `core` is used up, but GraphQL has a limit of its own: the PR's head is read over it.
    expect(await github.prHead(pr1)).toBe(fakePr().headRefOid);
    expect(gh.requests.map((r) => r.operation)).toEqual(["PullRequestActionState"]);
    // A REST read is refused on the spot: nothing goes to GitHub, as it would only be refused.
    const refused = await github.getMilestone(milestone1).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(AppError);
    expect((refused as AppError).message).toContain(refusal);
    expect(rateLimitOf(refused)).toEqual({ host: "github.com", resetAt });
    expect(isTransientHostError(refused)).toBe(true);
    expect(gh.requests).toHaveLength(1);
    // Still signed in, so the poll doesn't drop the host and its tasks stay held.
    expect(github.holdsTasks("github.com")).toBe(true);
    expect(github.host.reaches("github.com")).toBe(true);
  });

  it("posts a review and merges over GraphQL while only the REST limit is used up", async () => {
    const { gh, github } = rateLimited("core");
    await github.checkStatus();
    gh.prs.set("o/r#1", fakePr({ headRefOid: "abcdef1234567890" }));
    const posted = await github.postReview(pr1, { reviewedSha: "abcdef1", body: "Fine", comments: [] });
    expect(posted.headOid).toBe("abcdef1234567890");
    await github.merge(
      { ...ghLink("l1", 1), snapshot: mapPrSnapshot(fakePr({ headRefOid: "abcdef1234567890" }), repo) },
      { action: "merge", method: "squash" },
    );
    expect(gh.mutations.map((m) => m.operation)).toEqual(["PostPullRequestReview", "MergePullRequest"]);
  });

  it("refuses GraphQL actions when GraphQL's limit is the one used up", async () => {
    const { gh, github, resetAt, refusal } = rateLimited("graphql");
    await github.checkStatus();
    const refused = await github.prHead(pr1).catch((e: unknown) => e);
    expect((refused as Error).message).toBe(refusal);
    expect(rateLimitOf(refused)).toEqual({ host: "github.com", resetAt });
    expect(gh.requests).toEqual([]);
  });
});

describe("github poller schedule", () => {
  const idle = (id: string, number: number, syncedAgoMs: number, over: Partial<PrSnapshot> = {}): PrLink => ({
    ...ghLink(id, number),
    syncedAt: new Date(Date.now() - syncedAgoMs).toISOString(),
    snapshot: { ...mapPrSnapshot(fakePr({ number }), repo), updatedAt: "2026-10-01T10:00:00Z", ...over },
  });
  const fakes = (gh: ReturnType<typeof createFakeGithub>, ...numbers: number[]) =>
    numbers.forEach((n) => gh.prs.set(`o/r#${n}`, fakePr({ number: n })));

  it("polls only the PRs that are due, each at its own tier", async () => {
    const links = [
      ghLink("new", 1),
      idle("pending", 2, 25_000, { checks: "pending" }),
      idle("pending-fresh", 3, 5_000, { checks: "pending" }),
      idle("warm-fresh", 4, 60_000),
      idle("warm-due", 5, 125_000),
      idle("merged", 6, 10 * 60_000, { state: "merged" }),
      idle("merged-due", 7, 31 * 60_000, { state: "merged" }),
    ];
    const { gh, github, snapshots } = setup(links);
    fakes(gh, 1, 2, 3, 4, 5, 6, 7);
    await github.pollAll();
    expect([...snapshots.keys()].sort()).toEqual(["merged-due", "new", "pending", "warm-due"]);
    expect(gh.requests).toHaveLength(1);
  });

  it("logs nothing at info while idle, and the poll line at debug only when its counts change", async () => {
    const gh = createFakeGithub();
    fakes(gh, 1, 2);
    const links = [ghLink("l1", 1)];
    const lines: Record<"info" | "debug" | "warn", string[]> = { info: [], debug: [], warn: [] };
    const log = {
      info: (msg: string) => void lines.info.push(msg),
      debug: (msg: string) => void lines.debug.push(msg),
      warn: (msg: string) => void lines.warn.push(msg),
    };
    const { services } = fakeServices(links);
    const github = createGithubStack({ services: () => services, runGh: gh.runGh, fetch: gh.fetch, log });
    for (let i = 0; i < 5; i++) await github.pollAll(Date.now() + i * 3 * 60_000);
    links.push(ghLink("l2", 2));
    await github.pollAll(Date.now() + 20 * 60_000);
    expect(gh.requests).toHaveLength(6);
    expect(lines).toEqual({
      info: [],
      debug: ["[git] polled 1 of 1 PRs in 1 reads", "[git] polled 2 of 2 PRs in 1 reads"],
      warn: [],
    });
  });

  it("leaves a PR GitHub can't find, and a refused host, alone until the warm interval", async () => {
    const { gh, github, warnings } = setup([ghLink("bad", 404)]);
    await github.pollAll();
    await github.pollAll();
    expect(gh.requests).toHaveLength(1);
    await github.pollAll(Date.now() + 2 * 60_000);
    expect(gh.requests).toHaveLength(2);
    expect(warnings).toHaveLength(1);
  });

  it("reads a PR link that was just added, and only when polling is on", async () => {
    const link = ghLink("l1", 7);
    const on = setup([link]);
    fakes(on.gh, 7);
    await on.github.pollLink("l1");
    expect(on.snapshots.has("l1")).toBe(true);
    await on.github.pollLink("nope");
    expect(on.gh.requests).toHaveLength(1);

    const off = setup([link], { settings: { githubPolling: false } });
    await off.github.pollLink("l1");
    expect(off.gh.requests).toEqual([]);
  });

  it("reads a task's PRs when its panel opens only if the last read is older than 15 seconds", async () => {
    const other = { ...idle("other-task", 9, 60_000), taskId: "t2" };
    const { gh, github, snapshots } = setup([idle("stale", 1, 20_000), idle("fresh", 2, 5_000), other]);
    fakes(gh, 1, 2, 9);
    await github.viewTask("t1");
    expect([...snapshots.keys()]).toEqual(["stale"]);
    await github.viewTask("t1");
    expect(gh.requests).toHaveLength(2);
  });

  it("doesn't ask again from a panel or a new link while a PR is backed off", async () => {
    const link = { ...ghLink("bad", 404), taskId: "t1" };
    const { gh, github } = setup([link]);
    await github.pollAll();
    expect(gh.requests).toHaveLength(1);
    await github.viewTask("t1");
    await github.viewTask("t1");
    await github.pollLink("bad");
    expect(gh.requests).toHaveLength(1);
  });

  it("reads a link once when a poll and a panel ask for it at the same time", async () => {
    const link = { ...idle("l1", 1, 60_000), taskId: "t1" };
    const { gh, github } = setup([link]);
    fakes(gh, 1);
    await Promise.all([github.pollAll(Date.now() + 120_000), github.viewTask("t1"), github.pollLink("l1")]);
    expect(gh.requests).toHaveLength(1);
  });

  it("polls an open panel's PRs hot, for a while after it last asked", async () => {
    const { gh, github, snapshots } = setup([idle("quiet", 1, 10_000)]);
    fakes(gh, 1);
    await github.viewTask("t1");
    expect(snapshots.size).toBe(0);
    // Warm would wait two minutes; the panel makes it hot, so it is due 15 seconds on.
    await github.pollAll(Date.now() + 15_000);
    expect(snapshots.has("quiet")).toBe(true);
    snapshots.clear();
    // Past its TTL the panel no longer counts, so the PR is warm again and not due after a minute.
    await github.pollAll(Date.now() + 50_000);
    expect(snapshots.size).toBe(0);
  });
});

/** The task of the PR, whose epic delivers through a branch: the board's own word on where Sail may merge it. */
const INTO_EPIC: TargetFields = { integrationBranch: "epic/3-checkout" };

describe("github merge into an epic's branch", () => {
  const link = () => ghLink("l1", 7);

  it("merges with a merge commit at the checked head, then refreshes the snapshot", async () => {
    const { gh, github, snapshots } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    await github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" });
    expect(gh.mutations).toEqual([
      {
        operation: "MergePullRequest",
        input: { pullRequestId: "PR_o/r#7", mergeMethod: "MERGE", expectedHeadOid: "head-1" },
      },
    ]);
    expect(snapshots.get("l1")).toMatchObject({ state: "merged", baseRef: "epic/3-checkout" });
  });

  const epicInput = { base: "epic/3-checkout", headOid: "head-1" };
  const methodsSent = (gh: ReturnType<typeof setup>["gh"]) => gh.mutations.map((m) => m.input.mergeMethod);

  it("picks the merge method the repository allows: merge commit, then squash, rebase last", async () => {
    const cases = [
      { allowed: [true, true, true], method: "merge", sent: "MERGE" },
      { allowed: [false, true, false], method: "squash", sent: "SQUASH" },
      { allowed: [false, false, true], method: "rebase", sent: "REBASE" },
    ] as const;
    for (const { allowed, method, sent } of cases) {
      const { gh, github, snapshots } = setup([link()], { target: INTO_EPIC });
      const [mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed] = allowed;
      gh.repos.set("o/r", { ...repo, mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed });
      gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
      await expect(github.mergeIntoEpicBranch(link(), epicInput)).resolves.toEqual({ method });
      expect(methodsSent(gh)).toEqual([sent]);
      expect(snapshots.get("l1")).toMatchObject({ state: "merged" });
    }
  });

  it("writes the squash's message itself: the title, each commit's subject and the trailers once at the end", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: stackedCommits }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    expect(gh.mutations[0]!.input).toEqual({
      pullRequestId: "PR_o/r#7",
      mergeMethod: "SQUASH",
      expectedHeadOid: "head-1",
      ...stackedMessage,
    });
  });

  it("sends no message with a merge commit or a rebase, and one with a squash tried after a refusal", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: stackedCommits }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: true });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: stackedCommits }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    expect(methodsSent(gh)).toEqual(["MERGE", "REBASE"]);
    for (const { input } of gh.mutations) expect(input).not.toHaveProperty("commitBody");

    gh.mutations.length = 0;
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: stackedCommits }));
    gh.failNextMutation("Merge commits are not allowed on this repository.");
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).resolves.toEqual({ method: "squash" });
    expect(gh.mutations.map((m) => m.input.commitBody)).toEqual([undefined, stackedMessage.commitBody]);
  });

  it("keeps a long subject whole, which GitHub's own headline field would cut", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false });
    const long = "feat(server): write the board's own commit message whenever it squash-merges a task PR";
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: [{ headline: long }, { headline: "b" }] }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    expect(gh.mutations[0]!.input.commitBody).toBe(`- ${long}\n- b`);
  });

  it("keeps every commit's trailers when each body is only trailers", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false });
    const other = "Co-Authored-By: Other <o@example.com>";
    const messages = [
      { headline: "a", body: CLAUDE },
      { headline: "b", body: other },
    ];
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    expect(gh.mutations[0]!.input.commitBody).toBe(`- a\n- b\n\n${CLAUDE}\n${other}`);
  });

  it("leaves the body out past the commits it read, keeping their trailers", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", messages: stackedCommits, commitCount: 300 }));
    await github.mergeIntoEpicBranch(link(), epicInput);
    expect(gh.mutations[0]!.input).toMatchObject({ commitHeadline: "Add poller (#7)", commitBody: CLAUDE });
  });

  it("moves to the next method when GitHub refuses one as not allowed, and not for any other error", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    // The settings say a merge commit is fine; a ruleset on the branch says otherwise.
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    gh.failNextMutation("Merge commits are not allowed on this repository.");
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).resolves.toEqual({ method: "squash" });
    expect(methodsSent(gh)).toEqual(["MERGE", "SQUASH"]);

    // A ruleset requiring linear history words its refusal of a merge commit differently.
    gh.mutations.length = 0;
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    gh.failNextMutation("Repository rule violations found\n\nThis branch must not contain merge commits.");
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).resolves.toEqual({ method: "squash" });
    expect(methodsSent(gh)).toEqual(["MERGE", "SQUASH"]);

    gh.mutations.length = 0;
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    gh.failNextMutation("Base branch was modified. Review and try the merge again.");
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).rejects.toThrow(/Base branch was modified/);
    expect(methodsSent(gh)).toEqual(["MERGE"]);
  });

  it("throws GitHub's refusal when every allowed method is refused", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    gh.failNextMutation("Merge commits are not allowed on this repository.");
    gh.failNextMutation("Squash merges are not allowed on this repository.");
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).rejects.toThrow(
      /Squash merges are not allowed on this repository/,
    );
    expect(methodsSent(gh)).toEqual(["MERGE", "SQUASH"]);
  });

  it("fails with a clear message when the repository allows no merge method", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.repos.set("o/r", { ...repo, mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    await expect(github.mergeIntoEpicBranch(link(), epicInput)).rejects.toThrow(/allows no merge method/);
    expect(gh.mutations).toEqual([]);
  });

  it("never merges into the default branch, whatever it was asked", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "main" }));
    await expect(github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" })).rejects.toThrow(
      /never merges .* into the default branch \(main\)/,
    );
    await expect(github.mergeIntoEpicBranch(link(), { base: "main", headOid: "head-1" })).rejects.toThrow(
      MergeTargetError,
    );
    expect(gh.mutations).toEqual([]);
  });

  it("merges into an epic's branch that existed already, and only while it is the task's epic's", async () => {
    const adopted = { base: "develop", headOid: "head-1" };
    const yes = setup([link()], { target: { integrationBranch: "develop", integrationBranchAdopted: true } });
    yes.gh.prs.set("o/r#7", fakePr({ baseRefName: "develop" }));
    await expect(yes.github.mergeIntoEpicBranch(link(), adopted)).resolves.toEqual({ method: "merge" });
    for (const target of [
      {},
      { integrationBranch: "epic/3-checkout" },
      // Its own target wins over its epic's branch, and that is a merge by its own switch.
      { integrationBranch: "develop", targetBranch: "develop" },
    ]) {
      const no = setup([link()], { target });
      no.gh.prs.set("o/r#7", fakePr({ baseRefName: "develop" }));
      await expect(no.github.mergeIntoEpicBranch(link(), adopted)).rejects.toThrow(
        /isn't the branch of the task's epic/,
      );
      expect(no.gh.mutations).toEqual([]);
    }
  });

  it("keeps to the rules of a branch it didn't make, which an admin's account could merge past", async () => {
    for (const mergeStateStatus of ["BEHIND", "BLOCKED"]) {
      const theirs = setup([link()], { target: { integrationBranch: "develop", integrationBranchAdopted: true } });
      theirs.gh.prs.set("o/r#7", fakePr({ baseRefName: "develop", mergeStateStatus }));
      await expect(theirs.github.mergeIntoEpicBranch(link(), { base: "develop", headOid: "head-1" })).rejects.toThrow(
        `can't be merged yet (${mergeStateStatus})`,
      );
      expect(theirs.gh.mutations).toEqual([]);
      const own = setup([link()], { target: INTO_EPIC });
      own.gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", mergeStateStatus }));
      await own.github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" });
      expect(own.gh.mutations).toHaveLength(1);
    }
  });

  it("refuses a PR retargeted elsewhere, or moved past the checked head", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/4-other" }));
    await expect(github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" })).rejects.toThrow(
      /now merges into epic\/4-other/,
    );
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", headRefOid: "head-2" }));
    await expect(
      github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(gh.mutations).toEqual([]);
  });

  it("refreshes the snapshot when it doesn't merge, so the next check sees the new head", async () => {
    const { gh, github, snapshots } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout", headRefOid: "head-2" }));
    await expect(github.mergeIntoEpicBranch(link(), { base: "epic/3-checkout", headOid: "head-1" })).rejects.toThrow(
      "moved on to head-2",
    );
    expect(snapshots.get("l1")).toMatchObject({ headOid: "head-2" });
  });
});

describe("github merge into the task's target", () => {
  const link = () => ghLink("l1", 7);
  const input = { base: "main", headOid: "head-1", method: "squash" as const };
  const develop = { ...input, base: "develop" };
  const INTO_DEVELOP: TargetFields = { targetBranch: "develop" };

  it("merges with the given method at the checked head, then refreshes the snapshot", async () => {
    const { gh, github, snapshots } = setup([link()]);
    gh.prs.set("o/r#7", fakePr({ baseRefName: "main" }));
    await github.mergeIntoTarget(link(), input);
    expect(gh.mutations).toEqual([
      {
        operation: "MergePullRequest",
        input: { pullRequestId: "PR_o/r#7", mergeMethod: "SQUASH", expectedHeadOid: "head-1", ...defaultMessage },
      },
    ]);
    expect(snapshots.get("l1")).toMatchObject({ state: "merged", baseRef: "main" });
  });

  it("with no target named, refuses a PR into any branch but the default one", async () => {
    const { gh, github } = setup([link()]);
    for (const base of ["epic/3-checkout", "develop"]) {
      gh.prs.set("o/r#7", fakePr({ baseRefName: base }));
      await expect(github.mergeIntoTarget(link(), { ...input, base })).rejects.toThrow(
        /not the default branch \(main\)/,
      );
      await expect(github.mergeIntoTarget(link(), input)).rejects.toThrow(`now merges into ${base}, not main`);
    }
    expect(gh.mutations).toEqual([]);
  });

  it("merges into the named target, and tells the caller it isn't the default branch", async () => {
    const { gh, github } = setup([link()], { target: INTO_DEVELOP });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop" }));
    const asked: boolean[] = [];
    await github.mergeIntoTarget(link(), { ...develop, stillAllowed: (toDefault) => void asked.push(toDefault) });
    // Once on the host's answer, once more just before the merge is sent.
    expect(asked).toEqual([false, false]);
    expect(gh.mutations).toHaveLength(1);
  });

  it("refuses a PR retargeted since it was checked, whatever branch it goes into now", async () => {
    const { gh, github } = setup([link()], { target: INTO_DEVELOP });
    for (const base of ["main", "feat/other"]) {
      gh.prs.set("o/r#7", fakePr({ baseRefName: base }));
      await expect(github.mergeIntoTarget(link(), develop)).rejects.toThrow(`now merges into ${base}, not develop`);
      // Asked to follow it there, the task's own target still says no.
      await expect(github.mergeIntoTarget(link(), { ...input, base })).rejects.toThrow(/the task goes into develop/);
    }
    expect(gh.mutations).toEqual([]);
  });

  it("refuses a target changed on the board while the host answered", async () => {
    const target: TargetFields = { targetBranch: "develop" };
    const { gh, github } = setup([link()], { target });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop" }));
    let asked = 0;
    const stillAllowed = () => {
      asked += 1;
      target.targetBranch = "release/4";
    };
    await expect(github.mergeIntoTarget(link(), { ...develop, stillAllowed })).rejects.toThrow(
      /the task goes into release\/4 now/,
    );
    expect(asked).toBe(1);
    expect(gh.mutations).toEqual([]);
  });

  it("goes by the default branch's name on the host at that moment, not the one stored", async () => {
    const { gh, github } = setup([link()], { target: INTO_DEVELOP });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop" }));
    gh.defaults.branch = "develop";
    const stillAllowed = (toDefault: boolean) => {
      if (toDefault) throw new AppError("VALIDATION", "Into main is off");
    };
    await expect(github.mergeIntoTarget(link(), { ...develop, stillAllowed })).rejects.toThrow("Into main is off");
    expect(gh.mutations).toEqual([]);
  });

  it("refuses a deleted branch, one moved past the checked head, and one its branch rules hold back", async () => {
    const { gh, github } = setup([link()], { target: INTO_DEVELOP });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop", baseDeleted: true }));
    await expect(github.mergeIntoTarget(link(), develop)).rejects.toThrow(/develop, .* no longer exists/);
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop", headRefOid: "head-2" }));
    await expect(github.mergeIntoTarget(link(), develop)).rejects.toMatchObject({ code: "CONFLICT" });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "develop", mergeStateStatus: "BLOCKED" }));
    await expect(github.mergeIntoTarget(link(), develop)).rejects.toThrow(/can't be merged yet \(BLOCKED\)/);
    expect(gh.mutations).toEqual([]);
  });

  it("refuses a task that goes into its epic's branch", async () => {
    const { gh, github } = setup([link()], { target: INTO_EPIC });
    gh.prs.set("o/r#7", fakePr({ baseRefName: "epic/3-checkout" }));
    await expect(github.mergeIntoTarget(link(), { ...input, base: "epic/3-checkout" })).rejects.toThrow(
      MergeTargetError,
    );
    expect(gh.mutations).toEqual([]);
  });
});

describe("review threads", () => {
  it("reads a PR's threads and commits fresh, and resolves one", async () => {
    const { gh, github } = setup([]);
    gh.prs.set("o/r#7", {
      ...fakePr({
        reviewThreads: {
          nodes: [
            {
              id: "T1",
              isResolved: false,
              viewerCanResolve: true,
              comments: { nodes: [] },
              latest: { nodes: [{ body: prFixedReply("abc1234"), viewerDidAuthor: true }] },
            },
          ],
        },
      }),
      history: ["abc1234ffff", "head-1"],
    });
    const ref = { host: "github.com", repo: "o/r", number: 7 };
    expect(await github.reviewThreads(ref)).toEqual({
      headOid: "head-1",
      commits: ["abc1234ffff", "head-1"],
      threads: [
        {
          id: "T1",
          canResolve: true,
          lastCommentId: null,
          ownLast: false,
          lastReviewId: null,
          lastAuthor: null,
          lastTrusted: false,
          rootCommentId: null,
          rootReviewId: null,
          rootAuthor: null,
          speakers: [],
          reply: "fixed",
          fixedIn: "abc1234",
        },
      ],
    });
    await github.resolveReviewThread(ref, "T1");
    expect(gh.mutations).toEqual([{ operation: "ResolveReviewThread", input: { threadId: "T1" } }]);
    expect((await github.reviewThreads(ref)).threads).toEqual([]);
    await expect(github.resolveReviewThread(ref, "nope")).rejects.toThrow(/GitHub couldn't resolve the review thread/);
  });
});

describe("the epic's pull request", () => {
  const input = { host: "github.com", repo: "o/r", head: "epic/3-checkout", title: "feat: checkout", body: "Tasks" };

  it("opens a draft from the epic's branch into the default branch, once", async () => {
    const { gh, github } = setup([]);
    gh.prs.set("o/r#1", fakePr());
    expect(await github.ensureEpicPr(input)).toEqual({
      number: 101,
      url: "https://github.com/o/r/pull/101",
      created: true,
    });
    expect(gh.mutations).toEqual([
      {
        operation: "CreatePullRequest",
        input: {
          repositoryId: "R_o/r",
          baseRefName: "main",
          headRefName: "epic/3-checkout",
          title: "feat: checkout",
          body: "Tasks",
          draft: true,
        },
      },
    ]);
    expect(await github.ensureEpicPr(input)).toMatchObject({ number: 101, created: false });
    expect(gh.mutations).toHaveLength(1);
  });

  it("doesn't take a fork's pull request from a branch of the same name for the repository's own", async () => {
    const gh = createFakeGithub();
    const host = createGithubHost({ runGh: gh.runGh, fetch: gh.fetch });
    gh.prs.set("o/r#1", fakePr({ headRefName: "develop", isCrossRepository: true }));
    const at = { host: "github.com", repo: "o/r" };
    expect(await host.openPrFrom(at, "develop")).toBeNull();
    expect(await host.ensurePr({ ...input, head: "develop" })).toMatchObject({ number: 101, created: true });
    expect(await host.openPrFrom(at, "develop")).toMatchObject({ number: 101 });
  });

  it("opens a pull request like the old one from the branch that goes on, once, and leaves the old one", async () => {
    const gh = createFakeGithub();
    gh.prs.set("o/r#7", fakePr({ headRefName: "feat/poller" }));
    const fetch: FetchFn = async (url, init) =>
      url.endsWith("/repos/o/r/pulls/7")
        ? Response.json({
            number: 7,
            html_url: "https://github.com/o/r/pull/7",
            title: "Add poller",
            body: "Polls.\n",
            state: "open",
            draft: true,
            base: { ref: "epic/3", sha: "b" },
            head: { ref: "feat/poller", sha: "h" },
          })
        : gh.fetch(url, init);
    const host = createGithubHost({ runGh: gh.runGh, fetch });
    const ref = { host: "github.com", repo: "o/r", number: 7 };
    const opened = { number: 101, url: "https://github.com/o/r/pull/101" };
    expect(await host.continuePr(ref, "feat/poller-laptop")).toEqual({ ...opened, created: true });
    expect(gh.mutations).toEqual([
      {
        operation: "CreatePullRequest",
        input: {
          repositoryId: "R_o/r",
          baseRefName: "epic/3",
          headRefName: "feat/poller-laptop",
          title: "Add poller",
          body: "Polls.\n\nCarries on from #7, whose branch `feat/poller` is left as it is.",
          draft: true,
        },
      },
    ]);
    expect(await host.continuePr(ref, "feat/poller-laptop")).toEqual({ ...opened, created: false });
    expect(gh.prs.get("o/r#7")!.state).toBe("OPEN");
  });

  it("refuses the default branch as the epic's branch, and updates a description", async () => {
    const { gh, github } = setup([]);
    gh.prs.set("o/r#1", fakePr());
    await expect(github.ensureEpicPr({ ...input, head: "main" })).rejects.toThrow(/can't be the default branch/);
    await github.setPrBody({ host: "github.com", repo: "o/r", number: 1 }, "New body");
    expect(gh.mutations).toEqual([
      { operation: "UpdatePullRequestBody", input: { pullRequestId: "PR_o/r#1", body: "New body" } },
    ]);
  });
});

describe("the epic's branch", () => {
  const at = { host: "github.com", repo: "o/r" };
  const host = (gh = createFakeGithub()) => ({ gh, github: createGithubHost({ runGh: gh.runGh, fetch: gh.fetch }) });

  it("makes it from the newest commit on the default branch, once", async () => {
    const { gh, github } = host();
    expect(await github.ensureBranch(at, "epic/3-checkout")).toEqual({
      branch: "epic/3-checkout",
      defaultBranch: "main",
      created: true,
    });
    expect(gh.mutations).toEqual([
      {
        operation: "CreateRef",
        input: { repositoryId: "R_o/r", name: "refs/heads/epic/3-checkout", oid: "oid-o/r-main" },
      },
    ]);
    expect(await github.ensureBranch(at, "epic/3-checkout")).toMatchObject({ created: false });
    expect(gh.mutations).toHaveLength(1);
  });

  it("uses a branch that is there as it is, never moving it", async () => {
    const { gh, github } = host();
    gh.branches.set(
      "o/r",
      new Map([
        ["main", "m"],
        ["epic/3-checkout", "old"],
      ]),
    );
    expect(await github.ensureBranch(at, "epic/3-checkout")).toMatchObject({ created: false });
    expect(gh.mutations).toEqual([]);
    expect(gh.branches.get("o/r")!.get("epic/3-checkout")).toBe("old");
  });

  it("uses the branch somebody made at the same moment", async () => {
    const { gh, github } = host();
    gh.raceNextCreateRef();
    expect(await github.ensureBranch(at, "epic/3-checkout")).toMatchObject({ created: false });
    expect(gh.branches.get("o/r")!.get("epic/3-checkout")).toBe("oid-theirs");
  });

  it("refuses the default branch, names git refuses and an empty repository", async () => {
    const { gh, github } = host();
    await expect(github.ensureBranch(at, "main")).rejects.toThrow(/can't be the default branch \(main\)/);
    for (const bad of ["-x", "epic/a..b", "epic/a b", "epic/", "epic/x.lock", "epic/.x", ""]) {
      await expect(github.ensureBranch(at, bad)).rejects.toThrow(/isn't a branch name git takes/);
    }
    gh.branches.set("o/r", new Map());
    await expect(github.ensureBranch(at, "epic/3")).rejects.toThrow(/o\/r is empty/);
    expect(gh.mutations).toEqual([]);
  });

  it("says what GitHub refused, such as a rule", async () => {
    const { gh, github } = host();
    gh.failNextMutation("Repository rule violations found\n\nCannot create ref due to creations being restricted.");
    const error = await github.ensureBranch(at, "epic/3").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toMatch(/creations being restricted/);
    expect(gh.branches.get("o/r")!.has("epic/3")).toBe(false);
  });

  it("says when GitHub can't be reached", async () => {
    const gh = createFakeGithub();
    const github = createGithubHost({
      runGh: gh.runGh,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    const error = await github.ensureBranch(at, "epic/3").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toBe("Could not reach GitHub at github.com");
  });
});

describe("github merge", () => {
  const ready = (overrides = {}) => ({
    ...ghLink("l1", 7),
    snapshot: mapPrSnapshot(fakePr(overrides), repo),
  });

  it("merges with the expected head, then refreshes the snapshot", async () => {
    const link = ready();
    const { gh, github, snapshots } = setup([link]);
    gh.prs.set("o/r#7", fakePr());
    await github.merge(link, { action: "merge", method: "squash" });
    expect(gh.mutations).toEqual([
      {
        operation: "MergePullRequest",
        input: { pullRequestId: "PR_o/r#7", mergeMethod: "SQUASH", expectedHeadOid: "head-1", ...defaultMessage },
      },
    ]);
    expect(snapshots.get("l1")).toMatchObject({ state: "merged" });
  });

  it("writes its own message on a squash, and leaves a merge commit's to GitHub", async () => {
    const link = ready();
    const { gh, github } = setup([link]);
    gh.prs.set("o/r#7", fakePr({ messages: stackedCommits }));
    // Opened again before each merge: GitHub refuses to merge a merged PR.
    const reopen = () => (gh.prs.get("o/r#7")!.state = "OPEN");
    await github.merge(link, { action: "merge", method: "squash" });
    reopen();
    await github.merge(link, { action: "auto", method: "squash" });
    expect(gh.mutations.map((m) => m.input)).toEqual([
      expect.objectContaining(stackedMessage),
      expect.objectContaining(stackedMessage),
    ]);

    gh.mutations.length = 0;
    reopen();
    await github.merge(link, { action: "merge", method: "merge" });
    expect(gh.mutations[0]!.input).not.toHaveProperty("commitHeadline");
    expect(gh.mutations[0]!.input).not.toHaveProperty("commitBody");
  });

  it("refuses when the head moved since the snapshot, and shows the new head", async () => {
    const link = ready();
    const { gh, github, snapshots } = setup([link]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "head-2" }));
    await expect(github.merge(link, { action: "merge", method: "squash" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("new commits"),
    });
    expect(gh.mutations).toEqual([]);
    expect(snapshots.get("l1")).toMatchObject({ headOid: "head-2" });
  });

  it("surfaces GitHub's error as is", async () => {
    const link = ready();
    const { gh, github } = setup([link]);
    gh.prs.set("o/r#7", fakePr());
    gh.failNextMutation('Required status check "ci" is expected.');
    await expect(github.merge(link, { action: "merge", method: "merge" })).rejects.toMatchObject({
      code: "VALIDATION",
      message: 'Required status check "ci" is expected.',
    });
  });

  it("goes through auto-merge when a merge queue is on", async () => {
    const link = ready();
    const { gh, github } = setup([link]);
    gh.prs.set("o/r#7", fakePr({ isMergeQueueEnabled: true }));
    await github.merge(link, { action: "merge", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["EnableAutoMerge"]);
  });

  it("turns auto-merge on unless the PR can merge right away", async () => {
    const link = ready({ commits: rollup(checkRun("IN_PROGRESS", "")) });
    const { gh, github, snapshots } = setup([link]);
    gh.prs.set("o/r#7", fakePr({ mergeStateStatus: "BLOCKED" }));
    await github.merge(link, { action: "auto", method: "squash" });
    expect(gh.mutations).toEqual([
      {
        operation: "EnableAutoMerge",
        input: { pullRequestId: "PR_o/r#7", mergeMethod: "SQUASH", ...defaultMessage },
      },
    ]);
    expect(snapshots.get("l1")).toMatchObject({ autoMerge: "squash" });

    gh.mutations.length = 0;
    gh.prs.set("o/r#7", fakePr({ mergeStateStatus: "UNSTABLE" }));
    await github.merge(link, { action: "auto", method: "squash" });
    expect(gh.mutations.map((m) => m.operation)).toEqual(["MergePullRequest"]);
  });

  it("turns auto-merge off", async () => {
    const link = ready({ autoMergeRequest: { mergeMethod: "SQUASH" } });
    const { gh, github, snapshots } = setup([link]);
    gh.prs.set("o/r#7", fakePr({ autoMergeRequest: { mergeMethod: "SQUASH" } }));
    await github.merge(link, { action: "disable_auto" });
    expect(gh.mutations).toEqual([{ operation: "DisableAutoMerge", input: { pullRequestId: "PR_o/r#7" } }]);
    expect(snapshots.get("l1")).toMatchObject({ autoMerge: null });
  });

  it("refuses tasks not in Review, no permission, disallowed methods and other hosts", async () => {
    const link = ready();
    const notReview = setup([link], { status: "in_progress" });
    await expect(notReview.github.merge(link, { action: "merge", method: "squash" })).rejects.toThrow(/in Review/);

    const { gh, github } = setup([link]);
    await expect(github.merge(link, { action: "merge", method: "rebase" })).rejects.toThrow(/doesn't allow rebase/);
    const readOnly = { ...link, snapshot: { ...link.snapshot, canMerge: false } };
    await expect(github.merge(readOnly, { action: "merge", method: "squash" })).rejects.toThrow(/can't merge/);
    const noSnapshot = { ...link, snapshot: null };
    await expect(github.merge(noSnapshot, { action: "merge", method: "squash" })).rejects.toThrow(/Refresh/);
    await expect(
      github.merge(
        { ...ghLink("x", 1, "example.com"), snapshot: link.snapshot },
        { action: "merge", method: "squash" },
      ),
    ).rejects.toThrow(/Only GitHub/);
    expect(gh.requests).toEqual([]);
  });
});

describe("github postReview", () => {
  const ref = { host: "github.com", repo: "o/r", number: 7 };
  const comments = [{ path: "src/a.ts", line: 3, body: "A comment" }];

  it("posts one review as a comment, with its inline threads, against the PR's head", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    const posted = await github.postReview(ref, { reviewedSha: "abcdef1", body: "Summary", comments });
    expect(posted).toEqual({
      id: 901,
      url: "https://github.com/o/r/pull/7#pullrequestreview-901",
      headOid: "abcdef1234567890",
      folded: 0,
    });
    expect(gh.mutations).toEqual([
      {
        operation: "PostPullRequestReview",
        input: {
          pullRequestId: "PR_o/r#7",
          commitOID: "abcdef1234567890",
          event: "COMMENT",
          body: "Summary",
          threads: [{ path: "src/a.ts", line: 3, side: "RIGHT", body: "A comment" }],
        },
      },
    ]);
  });

  it("approves or requests changes only when asked to (other people's PRs, past the board's gate)", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    await github.postReview(ref, { reviewedSha: "abcdef1", body: "Fine", comments: [], event: "approve" });
    await github.postReview(ref, { reviewedSha: "abcdef1", body: "Fix it", comments, event: "request_changes" });
    expect(gh.mutations.map((m) => m.input.event)).toEqual(["APPROVE", "REQUEST_CHANGES"]);
  });

  it("cuts a body that would be too long for GitHub, also after folding the comments in", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    gh.failNextThreadedReview();
    await github.postReview(ref, {
      reviewedSha: "abcdef1",
      body: "x".repeat(50_000),
      comments: [{ path: "a.ts", line: 1, body: "y".repeat(40_000) }],
    });
    const retried = gh.mutations[1]!.input.body as string;
    expect(retried.length).toBeLessThan(65_536);
    expect(retried.endsWith("_…cut off_")).toBe(true);
  });

  it("posts a review with no inline comments without a threads field", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    await github.postReview(ref, { reviewedSha: "abcdef1234567890", body: "Nothing to fix", comments: [] });
    expect(gh.mutations[0]!.input).not.toHaveProperty("threads");
  });

  it("refuses when the PR's head isn't the commit the reviewer read", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    const refusal = await github
      .postReview(ref, { reviewedSha: "1234567", body: "x", comments })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(StaleReviewError);
    expect(refusal).toMatchObject({ code: "CONFLICT", head: "abcdef1234567890" });
    expect((refusal as Error).message).toContain("abcdef1");
    expect(gh.mutations).toEqual([]);
  });

  it("refuses when the PR's base isn't the one the reviewer read against, also when it was changed and changed back", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    const retargeted = "2026-10-01T10:00:00Z";
    const pr = (over: Partial<FakePr>) => gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890", ...over }));
    const post = (base: PrBase) =>
      github
        .postReview(ref, { reviewedSha: "abcdef1", base, body: "x", comments: [] })
        .catch((error: unknown) => error);
    pr({ baseRefName: "develop", baseChangedAt: retargeted });
    const base = await github.prBase(ref);
    expect(base).toEqual({ ref: "develop", changedAt: retargeted });
    pr({ baseRefName: "main", baseChangedAt: "2026-10-01T10:00:05Z" });
    expect(await post(base)).toBeInstanceOf(StaleBaseError);
    pr({ baseRefName: "develop", baseChangedAt: "2026-10-01T10:00:09Z" });
    expect(await post(base)).toBeInstanceOf(StaleBaseError);
    expect(gh.mutations).toEqual([]);
    // Retargeted seconds before the reviewer began: the diff it read is the one the PR has.
    pr({ baseRefName: "develop", baseChangedAt: retargeted });
    expect(await post(base)).toMatchObject({ id: 901 });
  });

  it("puts the inline comments in the body when GitHub refuses them", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    gh.failNextThreadedReview();
    const posted = await github.postReview(ref, { reviewedSha: "abcdef1", body: "Summary", comments });
    expect(posted.folded).toBe(1);
    const [, retry] = gh.mutations;
    expect(retry!.input).not.toHaveProperty("threads");
    expect(retry!.input.body).toContain("Summary");
    expect(retry!.input.body).toContain("`src/a.ts:3`");
    expect(retry!.input.body).toContain("A comment");
  });

  it("asks the caller after reading the PR and before each post, and posts nothing it refuses", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    const asked: number[] = [];
    const refused = new Error("the owner switched approving off");
    gh.failNextThreadedReview();
    const beforePost = () => {
      asked.push(gh.mutations.length);
      // The first post goes; the one with its comments folded in is refused.
      if (asked.length > 1) throw refused;
    };
    const posting = github.postReview(ref, { reviewedSha: "abcdef1", body: "x", comments, beforePost });
    await expect(posting).rejects.toBe(refused);
    expect(asked).toEqual([0, 1]);
    expect(gh.mutations).toHaveLength(1);
  });

  it("asks the caller again before resending a review GitHub refused for its cached token", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    // A first read caches the token the post is sent with.
    await github.prHead(ref);
    const refused = new Error("the owner switched approving off");
    let switchedOff = false;
    gh.unauthorizedNext("PostPullRequestReview", () => (switchedOff = true));
    const beforePost = () => {
      if (switchedOff) throw refused;
    };
    const posting = github.postReview(ref, { reviewedSha: "abcdef1", body: "x", comments: [], beforePost });
    await expect(posting).rejects.toBe(refused);
    expect(gh.mutations).toEqual([]);
  });

  describe("when GitHub answers with an error", () => {
    const body = `${prReviewHeader()}\n\nSummary`;
    const internal = "An internal error occurred, please try again.";

    it("counts the review as posted when GitHub created it all the same, without posting again", async () => {
      const { gh, github } = setup([ghLink("l1", 7)]);
      gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
      gh.failNextReview(internal, { landed: true });
      const posted = await github.postReview(ref, { reviewedSha: "abcdef1", body, comments: [] });
      expect(posted).toEqual({
        id: 901,
        url: "https://github.com/o/r/pull/7#pullrequestreview-901",
        headOid: "abcdef1234567890",
        folded: 0,
      });
      expect(gh.mutations.map((m) => m.operation)).toEqual(["PostPullRequestReview"]);
    });

    it("counts it as posted also when the review has inline comments, and doesn't fold them in", async () => {
      const { gh, github } = setup([ghLink("l1", 7)]);
      gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
      gh.failNextReview(internal, { landed: true });
      const posted = await github.postReview(ref, { reviewedSha: "abcdef1", body, comments });
      expect(posted).toMatchObject({ id: 901, folded: 0 });
      expect(gh.mutations).toHaveLength(1);
    });

    it("fails, labelled as GitHub's, with the kind kept, when no review is there; a transient one isn't folded", async () => {
      const { gh, github } = setup([ghLink("l1", 7)]);
      gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
      gh.failNextReview(internal, { landed: false });
      const error = await github.postReview(ref, { reviewedSha: "abcdef1", body, comments }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GithubApiError);
      expect(error).toMatchObject({ kind: "response", message: `GitHub couldn't post the review: ${internal}` });
      expect(isTransientHostError(error)).toBe(true);
      // One post, as it was: not the same review again without its comments.
      expect(gh.mutations.map((m) => m.operation)).toEqual(["PostPullRequestReview"]);
    });

    it("doesn't look for a review after a plain refusal", async () => {
      const { gh, github } = setup([ghLink("l1", 7)]);
      gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
      // An earlier review at this head must not stand in for one GitHub refused.
      gh.reviews.set("o/r#7", [{ databaseId: 1, url: "u1", body, oid: "abcdef1234567890" }]);
      gh.failNextMutation("Pull request review thread line must be part of the diff");
      await expect(github.postReview(ref, { reviewedSha: "abcdef1", body, comments: [] })).rejects.toThrow(/line must/);
      expect(gh.requests.map((r) => r.operation)).not.toContain("PullRequestViewerReviews");
    });

    it("ignores a review that isn't the post that failed: an older one, another commit's, another text", async () => {
      for (const review of [
        { databaseId: 1, url: "u1", body, oid: "abcdef1234567890", submittedAt: "2026-01-01T00:00:00Z" },
        { databaseId: 1, url: "u1", body, oid: "1111111111111111" },
        { databaseId: 2, url: "u2", body: "A review by hand", oid: "abcdef1234567890" },
      ]) {
        const { gh, github } = setup([ghLink("l1", 7)]);
        gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
        gh.reviews.set("o/r#7", [review]);
        gh.failNextReview(internal, { landed: false });
        await expect(github.postReview(ref, { reviewedSha: "abcdef1", body, comments: [] })).rejects.toThrow(
          /internal/,
        );
      }
    });
  });

  it("reports a host gh isn't signed in to, and GitHub's refusal", async () => {
    const { gh, github } = setup([ghLink("l1", 7)], { hosts: [] });
    await expect(
      github.postReview({ ...ref, host: "github.example.com" }, { reviewedSha: "abcdef1", body: "x", comments: [] }),
    ).rejects.toThrow(/not signed in to github\.example\.com/);
    const ok = setup([ghLink("l1", 7)]);
    await expect(ok.github.postReview(ref, { reviewedSha: "abcdef1", body: "x", comments: [] })).rejects.toThrow(
      /Could not resolve to a PullRequest/,
    );
    expect(gh.mutations).toEqual([]);
  });
});
