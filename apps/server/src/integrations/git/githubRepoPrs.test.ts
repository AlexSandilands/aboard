import { reviewMarker } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { fakePr } from "../../test/fakeGithub.ts";
import type { GithubApi } from "./githubApi.ts";
import { createGithubReads } from "./githubReads.ts";
import { createGithubRepoPrs, mapRepoPr, mapRepoPrChecks, type RepoPrData } from "./githubRepoPrs.ts";
import { mapPrSnapshot } from "./githubSnapshot.ts";

const HEAD = "a".repeat(40);

/** The detail query's answer, shaped as GitHub sends it (recorded, trimmed to what the mapping reads). */
const recorded = (over: Partial<RepoPrData["repository"]["pullRequest"]> = {}): RepoPrData => ({
  viewer: { login: "Owner" },
  repository: {
    pullRequest: {
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      title: "Add the thing",
      state: "OPEN",
      isDraft: false,
      author: { login: "Alice" },
      headRefOid: HEAD,
      headRefName: "feat/thing",
      baseRefName: "main",
      isCrossRepository: false,
      closingIssuesReferences: { nodes: [{ number: 5 }] },
      files: { totalCount: 2, nodes: [{ path: "src/a.ts" }, { path: "pnpm-lock.yaml" }] },
      commits: {
        nodes: [
          { commit: { oid: "b".repeat(40), committedDate: "2026-11-07T09:00:00Z", parents: { totalCount: 1 } } },
          { commit: { oid: HEAD, committedDate: "2026-11-07T10:00:00Z", parents: { totalCount: 2 } } },
        ],
      },
      head: {
        nodes: [
          {
            commit: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    // An older failed run of `test`, replaced by a newer green one.
                    {
                      kind: "CheckRun",
                      name: "test",
                      databaseId: 1,
                      status: "COMPLETED",
                      conclusion: "FAILURE",
                      completedAt: "2026-11-07T10:05:00Z",
                      isRequired: true,
                      checkSuite: { workflowRun: { workflow: { databaseId: 9 } } },
                    },
                    {
                      kind: "CheckRun",
                      name: "test",
                      databaseId: 2,
                      status: "COMPLETED",
                      conclusion: "SUCCESS",
                      completedAt: "2026-11-07T10:20:00Z",
                      isRequired: true,
                      checkSuite: { workflowRun: { workflow: { databaseId: 9 } } },
                    },
                    // Not required: its failure doesn't count.
                    {
                      kind: "CheckRun",
                      name: "preview",
                      databaseId: 3,
                      status: "COMPLETED",
                      conclusion: "FAILURE",
                      completedAt: "2026-11-07T10:30:00Z",
                      isRequired: false,
                    },
                  ],
                },
              },
            },
          },
        ],
      },
      latestReviews: { nodes: [{ author: { login: "Carol" }, state: "COMMENTED", body: "Hm" }] },
      reviews: {
        nodes: [
          {
            databaseId: 7,
            author: { login: "Owner" },
            state: "APPROVED",
            body: "ok",
            submittedAt: "2026-11-07T08:00:00Z",
            commit: { oid: "b".repeat(40) },
          },
        ],
      },
      comments: {
        nodes: [
          {
            id: "IC_1",
            databaseId: 11,
            url: "https://github.com/acme/app/pull/42#issuecomment-11",
            author: { login: "Owner" },
            body: "/sail stop",
            createdAt: "2026-11-07T07:00:00Z",
            lastEditedAt: null,
          },
        ],
      },
      reviewThreads: {
        nodes: [
          {
            id: "T1",
            isResolved: false,
            viewerCanResolve: true,
            comments: {
              nodes: [
                {
                  databaseId: 21,
                  author: { login: "Copilot" },
                  body: "Race here",
                  createdAt: "2026-11-07T10:40:00Z",
                  path: "src/a.ts",
                  line: 4,
                },
              ],
            },
          },
        ],
      },
      timelineItems: {
        nodes: [
          {
            kind: "ReviewDismissedEvent",
            createdAt: "2026-11-07T09:30:00Z",
            previousReviewState: "APPROVED",
            actor: { login: "Alice" },
            review: {
              author: { login: "Owner" },
              body: "ok",
              submittedAt: "2026-11-07T08:00:00Z",
              commit: { oid: "b".repeat(40) },
            },
          },
          // Open issues in this repository that mention the PR count; closed ones and other repositories' don't.
          {
            kind: "CrossReferencedEvent",
            source: { kind: "Issue", number: 50, state: "OPEN", repository: { nameWithOwner: "acme/app" } },
          },
          {
            kind: "CrossReferencedEvent",
            source: { kind: "Issue", number: 51, state: "CLOSED", repository: { nameWithOwner: "acme/app" } },
          },
          {
            kind: "CrossReferencedEvent",
            source: { kind: "Issue", number: 52, state: "OPEN", repository: { nameWithOwner: "acme/other" } },
          },
          {
            kind: "CrossReferencedEvent",
            source: { kind: "PullRequest", number: 53, state: "OPEN", repository: { nameWithOwner: "acme/app" } },
          },
        ],
      },
      ...over,
    },
  },
});

describe("readRepoPr", () => {
  it("counts the checks rulesets and classic branch protection require, so one that never reported is missing", async () => {
    const answers: Record<string, unknown> = {
      "/repos/acme/app/rules/branches/main": [
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } },
      ],
      "/repos/acme/app/branches/main": {
        protection: { required_status_checks: { contexts: ["test", "deploy-preview"] } },
      },
    };
    const api: GithubApi = {
      graphql: async () => recorded(),
      graphqlBatch: () => Promise.reject(new Error("no batch")),
      rest: async (_at, path) => answers[path],
    };
    const pr = await createGithubRepoPrs(api).readRepoPr({ host: "github.com", repo: "acme/app", number: 42 });
    expect(pr.checks.missing).toEqual(["deploy-preview"]);
  });

  it("reads the branch's rules again when asked to, though the poll's answer is kept", async () => {
    let required = ["test"];
    const api: GithubApi = {
      graphql: async () => recorded(),
      graphqlBatch: () => Promise.reject(new Error("no batch")),
      rest: async (_at, path) =>
        path.includes("/rules/")
          ? [
              {
                type: "required_status_checks",
                parameters: { required_status_checks: required.map((context) => ({ context })) },
              },
            ]
          : {},
    };
    const ref = { host: "github.com", repo: "acme/app", number: 42 };
    const prs = createGithubRepoPrs(api);
    const missing = async (options?: { freshRules?: boolean }) =>
      (await prs.readRepoPr(ref, undefined, options)).checks.missing;
    expect(await missing()).toEqual([]);
    required = ["test", "security"];
    expect(await missing()).toEqual([]);
    expect(await missing({ freshRules: true })).toEqual(["security"]);
    // What it read is kept for the next one.
    expect(await missing()).toEqual(["security"]);
  });

  it("fails, rather than judging with no required checks, when the branch's rules can't be read", async () => {
    const api: GithubApi = {
      graphql: async () => recorded(),
      graphqlBatch: () => Promise.reject(new Error("no batch")),
      rest: () => Promise.reject(new Error("HTTP 502")),
    };
    await expect(
      createGithubRepoPrs(api).readRepoPr({ host: "github.com", repo: "acme/app", number: 42 }),
    ).rejects.toThrow("HTTP 502");
  });
});

// Sail acts on what trusted people ask for on a PR, and on its own earlier posts: each of the three reads of a PR says
// whose a comment is, and none may take a stranger's for theirs.
describe("whose word a comment on a PR is", () => {
  const people = [
    ["the owner", "User", "boss", "OWNER"],
    ["a member", "User", "mate", "MEMBER"],
    ["a collaborator", "User", "carol", "COLLABORATOR"],
    ["someone who contributed before", "User", "past", "CONTRIBUTOR"],
    ["a stranger", "User", "eve", "NONE"],
    ["another bot", "Bot", "copilot", "NONE"],
    ["the board's account", "User", "Board-Login", "NONE"],
    ["the app's owner", "User", "Alex", "NONE"],
    ["an app the server had", "Bot", "old-board", "NONE"],
    ["a person with that app's name", "User", "old-board", "NONE"],
    ["a deleted account", null, null, "NONE"],
  ] as const;
  // All of them carry Sail's own mark, which anyone can copy.
  const posts = people.map(([, type, login, authorAssociation], i) => ({
    databaseId: i + 1,
    state: "COMMENTED",
    submittedAt: "2026-11-07T07:00:00Z",
    createdAt: "2026-11-07T07:00:00Z",
    body: `${reviewMarker({ event: "escalated", head: HEAD })}\nOver to you`,
    authorAssociation,
    viewerDidAuthor: login === "Board-Login",
    author: login === null ? null : { __typename: type, login },
    path: "a.ts",
    line: 1,
  }));
  const own = { users: new Set(["alex"]), bots: new Set(["old-board"]) };
  const trusted = ["the owner", "a member", "a collaborator"];
  /** The people whose posts, in the order above, pass. */
  const who = <T>(list: readonly T[] | undefined, passes: (post: T) => boolean) =>
    people.flatMap(([name], i) => (passes(list![i]!) ? [name] : []));

  it("is trusted only with access to the repository, and the board's own only by its accounts, in the poll", () => {
    const { reviews, conversationComments, reviewThreads, reviewComments } = mapPrSnapshot(
      fakePr({
        reviews: { nodes: posts },
        comments: { nodes: posts },
        reviewThreads: {
          nodes: posts.map((post) => ({ id: `T${post.databaseId}`, isResolved: false, comments: { nodes: [post] } })),
        },
      }),
      {},
      own,
    );
    const ours = ["the board's account", "the app's owner", "an app the server had"];
    const both: Array<Array<{ own: boolean; trusted: boolean }>> = [reviews!, conversationComments!];
    for (const list of both) {
      expect(list).toHaveLength(people.length);
      expect(who(list, (c) => c.trusted)).toEqual(trusted);
      expect(who(list, (c) => c.own)).toEqual(ours);
    }
    expect(who(reviewThreads, (t) => t.lastTrusted === true)).toEqual(trusted);
    expect(who(reviewThreads, (t) => t.ownLast)).toEqual(ours);
    // What the board answered last isn't asked for again.
    expect(reviewComments!.filter((c) => c.trusted).map((c) => people[c.id - 1]![0])).toEqual(trusted);
    expect(reviewComments!.map((c) => people[c.id - 1]![0])).toEqual(
      people.map(([name]) => name).filter((name) => !ours.includes(name)),
    );
  });

  it("is the same in the full read of a PR, where only the board's own posts count as the viewer's", () => {
    const nodes = posts.map((post) => ({ ...post, id: `IC_${post.databaseId}`, url: "https://github.com/c" }));
    const raw = {
      ...recorded({
        comments: { nodes },
        reviewThreads: { nodes: [{ id: "T1", isResolved: false, viewerCanResolve: true, comments: { nodes } }] },
      }),
      viewer: { login: "Board-Login" },
    };
    const pr = mapRepoPr(raw, "acme/app", [], own);
    const comments = pr.threads[0]!.comments;
    const ours = ["the board's account", "the app's owner", "an app the server had"];
    expect(who(comments, (c) => c.trusted)).toEqual(trusted);
    expect(who(comments, (c) => c.own)).toEqual(ours);
    expect(who(comments, (c) => c.bot)).toEqual(["another bot", "an app the server had"]);
    expect(who(pr.comments, (c) => c.author === "board-login")).toEqual(ours);
  });

  it("is the same in the comments an agent reads", async () => {
    const answer = posts.map((post, i) => ({
      id: post.databaseId,
      user: post.author && { login: post.author.login, type: people[i]![1] },
      body: post.body,
      created_at: post.createdAt,
      author_association: post.authorAssociation,
    }));
    const rest: GithubApi["rest"] = async (_at, path) => (path.includes("/issues/42/comments") ? answer : []);
    const reads = createGithubReads({ rest }, async () => ["board-login", "alex"]);
    const comments = await reads.getComments({ host: "github.com", repo: "acme/app", number: 42 });
    expect(who(comments, (c) => c.trusted)).toEqual(trusted);
    expect(who(comments, (c) => c.own)).toEqual(["the board's account", "the app's owner"]);
    expect(who(comments, (c) => c.bot)).toEqual(["another bot", "an app the server had"]);
  });
});

describe("postComment", () => {
  it("asks the caller after reading the PR's id, just before posting, and posts nothing it refuses", async () => {
    const sent: string[] = [];
    const api: GithubApi = {
      graphql: async (_at, query, _variables, opts) => {
        if (query.startsWith("mutation")) opts?.beforeSend?.();
        sent.push(/^(?:query|mutation)\s+(\w+)/.exec(query)![1]!);
        return { repository: { pullRequest: { id: "PR_1" } } };
      },
      graphqlBatch: () => Promise.reject(new Error("no batch")),
      rest: () => Promise.reject(new Error("no rest")),
    };
    const stop = new Error("Sail was paused");
    const asked: string[][] = [];
    const posting = createGithubRepoPrs(api).postComment(
      { host: "github.com", repo: "acme/app", number: 42 },
      "Hi",
      () => {
        asked.push([...sent]);
        throw stop;
      },
    );
    await expect(posting).rejects.toBe(stop);
    expect(asked).toEqual([["PullRequestNodeId"]]);
    expect(sent).toEqual(["PullRequestNodeId"]);
  });
});

describe("mapRepoPrChecks", () => {
  const run = (name: string, status: string, conclusion: string | null, required = false) => ({
    kind: "CheckRun",
    name,
    status,
    conclusion,
    completedAt: status === "COMPLETED" ? "2026-11-07T10:00:00Z" : null,
    isRequired: required,
  });

  it("names a required check from the rulesets that hasn't reported", () => {
    expect(
      mapRepoPrChecks(
        [run("test", "COMPLETED", "SUCCESS")],
        [
          { name: "test", app: null },
          { name: "lint", app: null },
        ],
      ),
    ).toMatchObject({
      failing: [],
      missing: ["lint"],
    });
  });

  it("counts a check only from the app that the rule names", () => {
    const from = (app: number, conclusion: string) => ({
      ...run("test", "COMPLETED", conclusion),
      databaseId: app,
      checkSuite: { app: { databaseId: app } },
    });
    const required = [{ name: "test", app: 15368 }];
    expect(mapRepoPrChecks([from(99, "SUCCESS")], required)).toMatchObject({ missing: ["test"] });
    expect(mapRepoPrChecks([from(99, "FAILURE"), from(15368, "SUCCESS")], required)).toMatchObject({
      failing: [],
      missing: [],
    });
  });
});

describe("unchangedSince", () => {
  const fakeApi = (answers: Record<string, unknown>): GithubApi & { paths: string[] } => {
    const paths: string[] = [];
    return {
      paths,
      graphql: () => Promise.reject(new Error("no graphql")),
      graphqlBatch: () => Promise.reject(new Error("no graphql")),
      rest: async (_host, path) => {
        paths.push(path);
        const key = Object.keys(answers).find((k) => path.endsWith(k));
        if (!key) throw new Error(`unexpected ${path}`);
        return answers[key];
      },
    };
  };
  const ref = { host: "github.com", repo: "acme/app", number: 42 };

  it("is false for a merge that brings in other code, and for a file served with no patch", async () => {
    const otherBranch = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "a.ts", patch: "+a" }] },
      "/compare/main...new": {
        status: "ahead",
        files: [
          { filename: "a.ts", patch: "+a" },
          { filename: "b.ts", patch: "+from another branch" },
        ],
      },
    });
    expect(await createGithubRepoPrs(otherBranch).unchangedSince(ref, "old", "new", "main")).toBe(false);
    const binary = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "logo.png" }] },
      "/compare/main...new": { status: "ahead", files: [{ filename: "logo.png" }] },
    });
    expect(await createGithubRepoPrs(binary).unchangedSince(ref, "old", "new", "main")).toBe(false);
  });

  it("is false when the author changed something", async () => {
    const api = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "a.ts", patch: "+a" }] },
      "/compare/main...new": { status: "ahead", files: [{ filename: "a.ts", patch: "+b" }] },
    });
    expect(await createGithubRepoPrs(api).unchangedSince(ref, "old", "new", "main")).toBe(false);
  });
});
