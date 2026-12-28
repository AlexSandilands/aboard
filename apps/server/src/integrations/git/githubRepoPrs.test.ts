import { reviewMarker } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { GithubApi } from "./githubApi.ts";
import { createGithubRepoPrs, mapRepoPr, mapRepoPrChecks, type RepoPrData } from "./githubRepoPrs.ts";
import type { OwnLogins } from "./githubSnapshot.ts";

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

describe("mapRepoPr", () => {
  it("maps a recorded answer, lower-casing logins", () => {
    const pr = mapRepoPr(recorded(), "acme/app", []);
    expect(pr).toMatchObject({
      number: 42,
      author: "alice",
      viewer: "owner",
      state: "open",
      headOid: HEAD,
      baseRef: "main",
      closingIssues: [5],
      referencingIssues: [50],
      files: { total: 2, paths: ["src/a.ts", "pnpm-lock.yaml"] },
      // Only the required check counts, by its newest run.
      checks: { pending: [], failing: [], missing: [], latestAt: "2026-11-07T10:20:00Z" },
    });
    expect(pr.commits.map((c) => c.parents)).toEqual([1, 2]);
    expect(pr.comments[0]).toMatchObject({ id: 11, nodeId: "IC_1", author: "owner", body: "/sail stop" });
    expect(pr.threads[0]!.comments[0]).toMatchObject({ id: 21, author: "copilot", path: "src/a.ts", line: 4 });
    expect(pr.dismissals).toEqual([
      {
        createdAt: "2026-11-07T09:30:00Z",
        actor: "alice",
        previousState: "APPROVED",
        review: { author: "owner", body: "ok", submittedAt: "2026-11-07T08:00:00Z", commitOid: "b".repeat(40) },
      },
    ]);
  });

  it("takes what Sail posted with another of the server's logins for the viewer's, and nothing else of theirs", () => {
    const comment = (id: number, author: { __typename: string; login: string }, body: string) => ({
      id: `IC_${id}`,
      databaseId: id,
      url: `https://github.com/acme/app/pull/42#issuecomment-${id}`,
      author,
      body,
      createdAt: "2026-11-07T07:00:00Z",
      lastEditedAt: null,
    });
    const marked = `${reviewMarker({ event: "escalated", head: HEAD })}\nOver to you`;
    const raw = (viewer: string) => ({
      ...recorded({
        comments: {
          nodes: [
            comment(1, { __typename: "Bot", login: "old-board" }, "From an app since disconnected"),
            comment(2, { __typename: "User", login: "old-board" }, "A person of that name"),
            comment(3, { __typename: "User", login: "Alex" }, marked),
            comment(4, { __typename: "User", login: "Alex" }, "/sail stop"),
            comment(5, { __typename: "Bot", login: "board" }, "From the app in use"),
            comment(6, { __typename: "User", login: "eve" }, marked),
          ],
        },
      }),
      viewer: { login: viewer },
    });
    const authors = (viewer: string, own: OwnLogins) =>
      mapRepoPr(raw(viewer), "acme/app", [], own).comments.map((c) => c.author);
    // The app, whose owner's gh posted before it was connected.
    expect(authors("board[bot]", { users: new Set(["alex"]), bots: new Set(["old-board"]) })).toEqual([
      "board[bot]",
      "old-board",
      "board[bot]",
      "alex",
      "board[bot]",
      "eve",
    ]);
    // gh, after both apps were disconnected.
    expect(authors("Alex", { users: new Set(), bots: new Set(["old-board", "board"]) })).toEqual([
      "alex",
      "old-board",
      "alex",
      "alex",
      "alex",
      "eve",
    ]);
  });

  it("says whose each thread comment is, the board's own by the account and not by Sail's mark", () => {
    const marked = `${reviewMarker({ finding: "" })}\nMine`;
    let databaseId = 0;
    const comment = (author: { __typename: string; login: string } | null, authorAssociation: string, body = "Hi") => ({
      databaseId: ++databaseId,
      authorAssociation,
      author,
      body,
      createdAt: "2026-11-07T07:00:00Z",
      path: "a.ts",
      line: 1,
    });
    const raw = {
      ...recorded({
        reviewThreads: {
          nodes: [
            {
              id: "T1",
              isResolved: false,
              viewerCanResolve: true,
              comments: {
                nodes: [
                  comment({ __typename: "Bot", login: "board" }, "NONE", marked),
                  comment({ __typename: "User", login: "Alex" }, "NONE", "By hand"),
                  comment({ __typename: "User", login: "board" }, "NONE", marked),
                  comment({ __typename: "Bot", login: "copilot" }, "NONE"),
                  comment({ __typename: "User", login: "carol" }, "MEMBER"),
                  comment(null, "NONE"),
                ],
              },
            },
          ],
        },
      }),
      viewer: { login: "board[bot]" },
    };
    const own = { users: new Set(["alex"]), bots: new Set<string>() };
    const [thread] = mapRepoPr(raw, "acme/app", [], own).threads;
    expect(thread!.comments.map(({ author, trusted, bot, own: ours }) => [author, trusted, bot, ours])).toEqual([
      ["board[bot]", false, true, true],
      ["alex", false, false, true],
      ["board", false, false, false],
      ["copilot", false, true, false],
      ["carol", true, false, false],
      [null, false, false, false],
    ]);
  });

  it("refuses an answer of another shape", () => {
    expect(() => mapRepoPr({ repository: null }, "acme/app", [])).toThrow("unexpected PR shape");
  });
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

  it("counts every check when none is required", () => {
    expect(mapRepoPrChecks([run("a", "IN_PROGRESS", null), run("b", "COMPLETED", "FAILURE")], [])).toMatchObject({
      pending: ["a"],
      failing: ["b"],
    });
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

  it("treats skipped and neutral runs as green and status contexts by their state", () => {
    const checks = mapRepoPrChecks(
      [
        run("a", "COMPLETED", "SKIPPED"),
        run("b", "COMPLETED", "NEUTRAL"),
        { kind: "StatusContext", context: "ci/legacy", state: "ERROR", createdAt: "2026-11-07T10:00:00Z" },
        { kind: "StatusContext", context: "deploy", state: "PENDING", createdAt: "2026-11-07T10:00:00Z" },
      ],
      [],
    );
    expect(checks).toMatchObject({ failing: ["ci/legacy"], pending: ["deploy"] });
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

  it("is true after merging the base branch in: the change against it is the same patch", async () => {
    const api = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "a.ts", patch: "@@ -1,1 +1,2 @@\n+a" }] },
      "/compare/main...new": { status: "ahead", files: [{ filename: "a.ts", patch: "@@ -1,1 +1,2 @@\n+a" }] },
    });
    expect(await createGithubRepoPrs(api).unchangedSince(ref, "old", "new", "main")).toBe(true);
  });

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

  it("after a rebase, compares the change against the base branch, ignoring where its hunks moved", async () => {
    const patch = (at: number) => `@@ -${at},3 +${at},4 @@\n context\n+added\n`;
    const api = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "a.ts", patch: patch(10) }] },
      "/compare/main...new": { status: "ahead", files: [{ filename: "a.ts", patch: patch(14) }] },
    });
    expect(await createGithubRepoPrs(api).unchangedSince(ref, "old", "new", "main")).toBe(true);
  });

  it("is false when the author changed something", async () => {
    const api = fakeApi({
      "/compare/main...old": { status: "ahead", files: [{ filename: "a.ts", patch: "+a" }] },
      "/compare/main...new": { status: "ahead", files: [{ filename: "a.ts", patch: "+b" }] },
    });
    expect(await createGithubRepoPrs(api).unchangedSince(ref, "old", "new", "main")).toBe(false);
  });
});
