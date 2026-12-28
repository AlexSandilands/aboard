import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeGithub, fakePr, type FakePr } from "../../test/fakeGithub.ts";
import { createGithubHost } from "./githubHost.ts";
import { createGhLogins, type GithubLogin } from "./githubLogins.ts";
import { REQUIRED_CHECKS_LAST_MS, REQUIRED_CHECKS_RETRY_MS, REQUIRED_CHECKS_TTL_MS } from "./githubRequiredChecks.ts";
import { createGhStatus } from "./githubStatus.ts";
import { prTier } from "./prPolling.ts";

type Check = Record<string, unknown>;
const run = (name: string, isRequired: boolean, conclusion: string | null = "SUCCESS"): Check => ({
  __typename: "CheckRun",
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  isRequired,
});
const checks = (...nodes: Check[]): Pick<FakePr, "commits"> => ({
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
});
const blocked = (over: Partial<FakePr>): FakePr =>
  fakePr({ polledMergeState: "BLOCKED", reviewDecision: null, ...over });

const REQUIRED = ["commitlint", "check (ubuntu-latest)", "check (windows-latest)"];
const reported = [run("commitlint", true), run("check (ubuntu-latest)", true)];
const windows = (conclusion: string | null) => [1, 2, 3, 4, 5, 6].map((n) => run(`windows (${n})`, false, conclusion));
/** The checks of a PR whose last required check waits for six other jobs, and isn't listed until they finish. */
const waiting = checks(...reported, ...windows(null));

const REF = { host: "github.com", repo: "o/r", number: 7 };

const setup = (pr: FakePr, required: string[] | "fail" = REQUIRED, low = false) => {
  const github = createFakeGithub();
  github.prs.set("o/r#7", pr);
  github.requiredChecks.set("o/r@main", required === "fail" ? "fail" : { rulesets: required });
  const gh = createGhLogins({ runGh: github.runGh, status: createGhStatus(github.runGh) });
  const allowance = { low };
  const login = (): GithubLogin => {
    const inUse = gh();
    return allowance.low ? { ...inUse, rateLimits: { ...inUse.rateLimits, low: (_, kind) => kind === "rest" } } : inUse;
  };
  const host = createGithubHost({ login, fetch: github.fetch, log: { warn: () => {} } });
  const read = async () => {
    const [snapshot] = await host.readSnapshots("github.com", "o/r", [7]);
    if (!snapshot || "error" in snapshot) throw new Error(snapshot?.error);
    return snapshot;
  };
  const lookups = () => github.requests.filter((r) => r.operation.startsWith("Branch")).length;
  return { github, host, read, lookups, allowance };
};

afterEach(() => vi.useRealTimers());

describe("required checks that haven't reported", () => {
  it("counts as pending while a required check isn't listed yet", async () => {
    const { host, read } = setup(blocked(waiting));
    const expected = { checks: "pending", optionalChecks: { pending: 6, failing: 0 }, mergeState: "blocked" };
    expect(await read()).toMatchObject(expected);
    expect(await host.readSnapshot(REF)).toMatchObject(expected);
  });

  it("stays pending, and hot, for a required check that never reports once nothing else runs", async () => {
    const { read } = setup(blocked(checks(...reported, ...windows("SUCCESS"))));
    const snapshot = await read();
    expect(snapshot.checks).toBe("pending");
    expect(snapshot).not.toHaveProperty("optionalChecks");
    const old = "2026-10-01T10:00:00Z";
    const link = { kind: "pr", createdAt: old, syncedAt: old, snapshot } as Parameters<typeof prTier>[0];
    expect(prTier(link, Date.parse("2026-10-02T10:00:00Z"), false)).toBe("hot");
  });

  it("sees one that classic branch protection requires, and one that reports as a commit status", async () => {
    const { github, read } = setup(blocked(waiting));
    github.requiredChecks.set("o/r@main", { classic: ["commitlint", "deploy"] });
    expect((await read()).checks).toBe("pending");
    const status = { __typename: "StatusContext", context: "deploy", state: "SUCCESS", isRequired: true };
    github.prs.set("o/r#7", blocked(checks(...reported, status, ...windows(null))));
    expect((await read()).checks).toBe("passing");
  });

  describe("a check that must come from one app", () => {
    const ACTIONS = 15368;
    const windowsCheck = { name: "check (windows-latest)", app: ACTIONS };
    const from = (app: number) => ({
      ...run(windowsCheck.name, app === ACTIONS),
      checkSuite: { app: { databaseId: app } },
    });
    const status = (isRequired: boolean) => ({
      __typename: "StatusContext",
      context: windowsCheck.name,
      state: "SUCCESS",
      isRequired,
    });
    it.each([
      ["another app's check", from(99), "pending"],
      ["that app's check", from(ACTIONS), "passing"],
      ["a commit status GitHub doesn't count", status(false), "pending"],
      ["a commit status GitHub counts", status(true), "passing"],
    ])("goes by who reported it: %s", async (_name, check, expected) => {
      const { github, read } = setup(blocked(checks(...reported, check)));
      github.requiredChecks.set("o/r@main", { rulesets: [windowsCheck] });
      expect((await read()).checks).toBe(expected);
      const classic = setup(blocked(checks(...reported, check)));
      classic.github.requiredChecks.set("o/r@main", { classic: [windowsCheck] });
      expect((await classic.read()).checks).toBe(expected);
    });

    it("takes any source where classic protection says any", async () => {
      const { github, read } = setup(blocked(checks(...reported, from(99))));
      github.requiredChecks.set("o/r@main", { classic: [{ ...windowsCheck, app: -1 }] });
      expect((await read()).checks).toBe("passing");
    });
  });

  it("reads them with the server's app too, with its token for the repository", async () => {
    const { github } = setup(blocked(waiting));
    const gh = createGhLogins({ runGh: github.runGh, status: createGhStatus(github.runGh) });
    const asked: (string | null)[] = [];
    const tokens: GithubLogin["tokens"] = {
      get: async (_host, repo) => {
        asked.push(repo);
        return { token: "app", cached: false };
      },
      clear: () => {},
    };
    const app: GithubLogin = { ...gh(), kind: "app", tokens, canMerge: async () => true };
    const host = createGithubHost({ login: () => app, fetch: github.fetch, log: { warn: () => {} } });
    expect(await host.readSnapshot(REF)).toMatchObject({ checks: "pending", canMerge: true });
    expect(asked).toEqual(["o/r", "o/r", "o/r"]);
  });

  it("fails when a required check failed, whatever else is missing", async () => {
    const { read, lookups } = setup(blocked(checks(run("commitlint", true, "FAILURE"), ...windows(null))));
    expect((await read()).checks).toBe("failing");
    expect(lookups()).toBe(0);
  });

  it("passes once every required check is in, though something else blocks the merge", async () => {
    const all = checks(...reported, run("check (windows-latest)", true), ...windows(null));
    const { read } = setup(blocked(all));
    expect(await read()).toMatchObject({ checks: "passing", mergeState: "blocked", unresolvedThreads: 0 });
    const reviewThreads = { nodes: [{ id: "T1", isResolved: false, comments: { nodes: [] } }] };
    const threads = setup(blocked({ ...all, reviewThreads }));
    expect(await threads.read()).toMatchObject({ checks: "passing", unresolvedThreads: 1 });
    const review = setup(blocked({ ...all, reviewDecision: "REVIEW_REQUIRED" }));
    expect((await review.read()).checks).toBe("passing");
  });

  it("is pending when both a review and a required check are missing", async () => {
    const { read } = setup(blocked({ ...waiting, reviewDecision: "REVIEW_REQUIRED" }));
    expect(await read()).toMatchObject({ checks: "pending", reviewDecision: "review_required" });
  });

  it("passes when the branch requires no checks", async () => {
    const { read } = setup(blocked(checks(run("ci", false))), []);
    expect((await read()).checks).toBe("passing");
  });

  it("stays pending while GitHub hasn't worked the merge out yet, as after another PR merged", async () => {
    const { github, read, lookups } = setup(blocked(waiting));
    expect((await read()).checks).toBe("pending");
    github.prs.set("o/r#7", blocked({ ...waiting, polledMergeState: "UNKNOWN" }));
    expect(await read()).toMatchObject({ checks: "pending", mergeState: "unknown" });
    expect(lookups()).toBe(2);
    // Nothing says that running checks block it, so without the rules the verdict stays.
    const unread = setup(blocked({ ...waiting, polledMergeState: "UNKNOWN" }), "fail");
    expect((await unread.read()).checks).toBe("passing");
  });

  it("reads the rules only for an open PR that would be passing while GitHub may be blocking it", async () => {
    const { github, read, lookups } = setup(blocked(waiting));
    for (const over of [{ polledMergeState: "UNSTABLE" }, { isDraft: true }, { state: "MERGED" }, { commits: null }]) {
      github.prs.set("o/r#7", blocked({ ...waiting, ...over }));
      expect((await read()).checks).toBe("commits" in over ? "none" : "passing");
    }
    expect(lookups()).toBe(0);
  });

  it("keeps a branch's answer over several polls and PRs, then reads it again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { github, host, read, lookups } = setup(blocked(waiting));
    github.prs.set("o/r#8", blocked(waiting));
    await host.readSnapshots("github.com", "o/r", [7, 8]);
    await read();
    expect(lookups()).toBe(2);
    github.requiredChecks.set("o/r@main", { rulesets: ["commitlint"] });
    vi.setSystemTime(Date.now() + REQUIRED_CHECKS_TTL_MS);
    expect((await read()).checks).toBe("passing");
    expect(lookups()).toBe(4);
  });

  describe("when the rules can't be read", () => {
    it("takes other running checks as what blocks the merge, and asks again after a minute", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { github, read, lookups } = setup(blocked(waiting), "fail");
      expect((await read()).checks).toBe("pending");
      expect((await read()).checks).toBe("pending");
      expect(lookups()).toBe(2);
      github.requiredChecks.set("o/r@main", { rulesets: ["commitlint"] });
      vi.setSystemTime(Date.now() + REQUIRED_CHECKS_RETRY_MS);
      expect((await read()).checks).toBe("passing");
    });

    it.each(["REVIEW_REQUIRED", "CHANGES_REQUESTED"])("takes a review as it instead: %s", async (reviewDecision) => {
      const { read } = setup(blocked({ ...waiting, reviewDecision }), "fail");
      expect((await read()).checks).toBe("passing");
    });

    it("keeps the verdict when nothing else runs", async () => {
      const { read } = setup(blocked(checks(...reported, ...windows("SUCCESS"))), "fail");
      expect((await read()).checks).toBe("passing");
    });
  });

  it.each(["low", "fail"])("goes by the last good answer for an hour when it can't ask again: %s", async (why) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { github, read, lookups, allowance } = setup(blocked(checks(...reported, ...windows("SUCCESS"))));
    expect((await read()).checks).toBe("pending");
    if (why === "low") allowance.low = true;
    else github.requiredChecks.set("o/r@main", "fail");
    vi.setSystemTime(Date.now() + REQUIRED_CHECKS_TTL_MS);
    expect((await read()).checks).toBe("pending");
    expect(lookups()).toBe(why === "low" ? 2 : 4);
    vi.setSystemTime(Date.now() + REQUIRED_CHECKS_LAST_MS);
    expect((await read()).checks).toBe("passing");
  });

  it("doesn't read them while the allowance runs low, nor for more checks than one page", async () => {
    const low = setup(blocked(waiting), REQUIRED, true);
    expect((await low.read()).checks).toBe("pending");
    const many = Array.from({ length: 98 }, (_, i) => run(`job ${i}`, false));
    const paged = setup(blocked(checks(...reported, ...many)));
    expect((await paged.read()).checks).toBe("passing");
    expect(low.lookups() + paged.lookups()).toBe(0);
  });
});
