import { type AppSettings, type TaskLink, type TaskStatus, type TargetFields } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../../errors.ts";
import { createFakeGithub, createGithubStack, fakePr, type FakePr } from "../../test/fakeGithub.ts";
import { defaultSettings } from "../../test/fixtures.ts";
import { StaleBaseError, StaleReviewError, type PrBase } from "./gitHost.ts";
import { mapPrSnapshot } from "./githubSnapshot.ts";
import { MergeTargetError } from "./prMerge.ts";
import { createGithubHost } from "./githubHost.ts";
import type { PrPollerServices } from "./prPoller.ts";
import type { LinkSnapshot, TasksService } from "../../services/types.ts";

/** The services the poller and the merges read. */
type GithubServices = PrPollerServices & { tasks: Pick<TasksService, "summary"> };

const rollup = (...nodes: Array<Record<string, unknown>>) => ({
  nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }],
});

const checkRun = (status: string, conclusion: string) => ({ __typename: "CheckRun", name: "ci", status, conclusion });

/** The squash message for fakePr's PR #7: its title and one commit with no body. */
const defaultMessage = { commitHeadline: "Add poller (#7)", commitBody: "" };

const repo = {
  squashMergeAllowed: true,
  mergeCommitAllowed: true,
  rebaseMergeAllowed: false,
  autoMergeAllowed: true,
  viewerPermission: "WRITE",
};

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

describe("the epic's pull request", () => {
  const input = { host: "github.com", repo: "o/r", head: "epic/3-checkout", title: "feat: checkout", body: "Tasks" };

  it("doesn't take a fork's pull request from a branch of the same name for the repository's own", async () => {
    const gh = createFakeGithub();
    const host = createGithubHost({ runGh: gh.runGh, fetch: gh.fetch });
    gh.prs.set("o/r#1", fakePr({ headRefName: "develop", isCrossRepository: true }));
    const at = { host: "github.com", repo: "o/r" };
    expect(await host.openPrFrom(at, "develop")).toBeNull();
    expect(await host.ensurePr({ ...input, head: "develop" })).toMatchObject({ number: 101, created: true });
    expect(await host.openPrFrom(at, "develop")).toMatchObject({ number: 101 });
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

  it("approves or requests changes only when asked to (other people's PRs, past the board's gate)", async () => {
    const { gh, github } = setup([ghLink("l1", 7)]);
    gh.prs.set("o/r#7", fakePr({ headRefOid: "abcdef1234567890" }));
    await github.postReview(ref, { reviewedSha: "abcdef1", body: "Fine", comments: [], event: "approve" });
    await github.postReview(ref, { reviewedSha: "abcdef1", body: "Fix it", comments, event: "request_changes" });
    expect(gh.mutations.map((m) => m.input.event)).toEqual(["APPROVE", "REQUEST_CHANGES"]);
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
});
