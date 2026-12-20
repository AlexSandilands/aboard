import { describe, expect, it } from "vitest";
import { createFakeGithub, fakePr } from "../../test/fakeGithub.ts";
import type { GraphqlError } from "./githubApi.ts";
import { createGithubHost } from "./githubHost.ts";
import { hasNoCi, noCiQuery } from "./githubNoCi.ts";

const none = { checkSuites: { totalCount: 0 }, statusCheckRollup: null };
const suite = { checkSuites: { totalCount: 1 }, statusCheckRollup: null };
const status = { checkSuites: { totalCount: 0 }, statusCheckRollup: { state: "SUCCESS" } };
type Commit = typeof none | typeof suite | typeof status;

const HEAD = "head-1";
const FILE = { type: "tree" };

/** What GitHub answers for one PR (#7, as `pr0`), as it does: a NOT_FOUND error for each path that isn't there. */
function answer(
  over: {
    workflows?: "head" | "base" | "default";
    head?: Commit;
    history?: Commit[];
    recent?: { number: number; commit: Commit }[];
  } = {},
) {
  const errors: GraphqlError[] = [];
  const file = (where: "head" | "base" | "default", path: (string | number)[]) => {
    if (over.workflows === where) return FILE;
    errors.push({ type: "NOT_FOUND", path: ["repository", ...path, "workflows"], message: "Could not resolve file" });
    return null;
  };
  const recent = over.recent ?? [
    { number: 6, commit: none },
    { number: 7, commit: none },
  ];
  const data = {
    repository: {
      defaultBranchRef: {
        target: {
          workflows: file("default", ["defaultBranchRef", "target"]),
          history: { nodes: over.history ?? [none, none] },
        },
      },
      recent: { nodes: recent.map((p) => ({ number: p.number, commits: { nodes: [{ commit: p.commit }] } })) },
      pr0: {
        baseRef: { target: { workflows: file("base", ["pr0", "baseRef", "target"]) } },
        commits: {
          nodes: [
            {
              commit: {
                oid: HEAD,
                workflows: file("head", ["pr0", "commits", "nodes", 0, "commit"]),
                ...(over.head ?? none),
              },
            },
          ],
        },
      },
    },
  };
  return { data, errors };
}

const pr = { number: 7, headOid: HEAD };

describe("hasNoCi", () => {
  it("is true with no workflow anywhere and nothing reported on the head, other PRs or the default branch", () => {
    expect(hasNoCi(answer(), "pr0", pr)).toBe(true);
  });

  it.each(["head", "base", "default"] as const)("sees a workflow that is only on the %s", (workflows) => {
    expect(hasNoCi(answer({ workflows }), "pr0", pr)).toBe(false);
  });

  it.each([
    ["an app's check suite with no runs", suite],
    ["a commit status", status],
  ])("sees %s, on the head, another PR or the default branch", (_, commit) => {
    expect(hasNoCi(answer({ head: commit }), "pr0", pr)).toBe(false);
    expect(hasNoCi(answer({ history: [none, commit] }), "pr0", pr)).toBe(false);
    expect(hasNoCi(answer({ recent: [{ number: 6, commit }] }), "pr0", pr)).toBe(false);
  });

  it("doesn't know in a repository's first PR", () => {
    expect(hasNoCi(answer({ recent: [{ number: 7, commit: none }] }), "pr0", pr)).toBe(false);
    expect(hasNoCi(answer({ recent: [] }), "pr0", pr)).toBe(false);
  });

  it("doesn't know when the head moved since the PR was read", () => {
    expect(hasNoCi(answer(), "pr0", { ...pr, headOid: "head-0" })).toBe(false);
    expect(hasNoCi(answer(), "pr0", { ...pr, headOid: null })).toBe(false);
  });

  it("doesn't know from a partial answer", () => {
    expect(hasNoCi({ data: null, errors: [] }, "pr0", pr)).toBe(false);
    expect(hasNoCi(answer(), "pr1", pr)).toBe(false);
    // A bare null, with no error saying the path isn't there, isn't an answer.
    expect(hasNoCi({ ...answer(), errors: answer().errors.slice(1) }, "pr0", pr)).toBe(false);
    // A failed field reads as null, as "nothing reported" does: the error tells them apart.
    const failed = (...path: (string | number)[]) => {
      const { data, errors } = answer();
      return { data, errors: [...errors, { type: "INTERNAL", path: ["repository", ...path], message: "Try again" }] };
    };
    expect(hasNoCi(failed("pr0", "commits", "nodes", 0, "commit", "statusCheckRollup"), "pr0", pr)).toBe(false);
    expect(hasNoCi(failed("recent", "nodes", 0, "commits"), "pr0", pr)).toBe(false);
    expect(hasNoCi(failed(), "pr0", pr)).toBe(false);
    expect(hasNoCi({ ...answer(), errors: [...answer().errors, { message: "Timeout" }] }, "pr0", pr)).toBe(false);
    // Another PR's failure in the same batch says nothing about this one.
    expect(hasNoCi(failed("pr1"), "pr0", pr)).toBe(true);
  });

  it("reads each PR under the poll's alias, with its number as a variable", () => {
    const { query, variables } = noCiQuery([4, 9]);
    expect(query).toContain("pr1: pullRequest(number: $n1)");
    expect(variables).toEqual({ n0: 4, n1: 9 });
  });
});

describe("noCi on the snapshots GitHub's host reads", () => {
  const noChecks = { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } };
  const setup = () => {
    const github = createFakeGithub();
    const host = createGithubHost({ runGh: github.runGh, fetch: github.fetch, log: { warn: () => {} } });
    const lookups = () => github.requests.filter((r) => r.operation === "RepositoryCi");
    return { github, host, lookups };
  };

  it("asks once per batch, only about open PRs without checks", async () => {
    const { github, host, lookups } = setup();
    github.prs.set("o/r#6", fakePr());
    github.prs.set("o/r#7", fakePr(noChecks));
    github.prs.set("o/r#8", fakePr({ ...noChecks, isDraft: true }));
    github.prs.set("o/r#9", fakePr({ ...noChecks, state: "MERGED" }));
    github.answerNoCi(() => answer());
    const read = await host.readSnapshots("github.com", "o/r", [6, 7, 8, 9]);
    expect(read.map((r) => "noCi" in r && r.noCi)).toEqual([false, true, false, false]);
    expect(lookups().map((r) => r.variables)).toEqual([{ owner: "o", name: "r", n0: 7 }]);
    expect(await host.readSnapshot({ host: "github.com", repo: "o/r", number: 7 })).toMatchObject({ noCi: true });
    await host.readSnapshots("github.com", "o/r", [6]);
    expect(lookups()).toHaveLength(2);
  });

  it("leaves it out, and keeps the snapshots, when the lookup fails", async () => {
    const { github, host, lookups } = setup();
    github.prs.set("o/r#7", fakePr(noChecks));
    for (const fail of [
      () => ({ data: null, errors: [{ type: "INTERNAL", message: "Something went wrong" }] }),
      () => {
        throw new Error("socket hang up");
      },
    ]) {
      github.answerNoCi(fail);
      const [snapshot] = await host.readSnapshots("github.com", "o/r", [7]);
      expect(snapshot).toMatchObject({ state: "open", checks: "none" });
      expect(snapshot).not.toHaveProperty("noCi");
    }
    expect(lookups()).toHaveLength(2);
  });
});
