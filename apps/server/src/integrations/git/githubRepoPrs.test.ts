import { describe, expect, it } from "vitest";
import type { GithubApi } from "./githubApi.ts";
import { createGithubRepoPrs, mapRepoPrChecks, type RepoPrData } from "./githubRepoPrs.ts";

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
