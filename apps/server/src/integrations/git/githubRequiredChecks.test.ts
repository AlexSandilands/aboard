import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeGithub, fakePr, type FakePr } from "../../test/fakeGithub.ts";
import { createGithubHost } from "./githubHost.ts";
import { createGhLogins, type GithubLogin } from "./githubLogins.ts";
import { REQUIRED_CHECKS_RETRY_MS } from "./githubRequiredChecks.ts";
import { createGhStatus } from "./githubStatus.ts";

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
  });
});
