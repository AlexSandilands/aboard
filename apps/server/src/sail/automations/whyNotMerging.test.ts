import { asOwner } from "../../test/signIn.ts";
import {
  GITHUB_HOST,
  NO_CHECKS_WAIT_MS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_REVIEW_PRS,
  clockTime,
  type PrSnapshot,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderTaskDetail } from "../../mcp/format.ts";
import { createTestHarness } from "../../test/harness.ts";
import { ownersTask } from "../../test/tasks.ts";
import { rateLimitDeferral } from "../engine.ts";

const plan = { phases: [{ title: "Do", steps: [{ title: "it", status: "done" as const }] }] };
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const EPIC_BRANCH = "epic/1-checkout";

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "open",
  title: "fix: the thing",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  mergeState: "clean",
  headRef: "fix/thing",
  baseRef: "main",
  defaultBranch: "main",
  updatedAt: null,
  headOid: SHA,
  canMerge: true,
  mergeMethods: ["squash"],
  ...over,
});

/** A task in Review with "merge it" on and a ready PR, with Merge ready PRs and Into main on: one that merges. */
function setup(opts: { epic?: boolean; target?: string; pr?: Partial<PrSnapshot> } = {}) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const epic = opts.epic ? s.tasks.create({ projectId: project.id, title: "Checkout", kind: "epic" }) : null;
  if (epic) s.tasks.setDelivery(epic.id, "integration", EPIC_BRANCH, "user");
  const task = ownersTask(s, {
    projectId: project.id,
    title: "Task",
    plan,
    ...(epic ? { epicId: epic.id } : {}),
    links: [{ value: "https://github.com/acme/app/pull/7" }],
  });
  s.tasks.update(task.id, { autoReview: false, autoMerge: true }, "user");
  if (opts.target) asOwner(() => s.tasks.update(task.id, { targetBranch: opts.target! }, "user"));
  s.tasks.move(task.id, { status: "review" }, "agent");
  const link = () => s.tasks.summary(task.id).links.find((l) => l.kind === "pr")!.id;
  const setPr = (over: Partial<PrSnapshot> = {}) =>
    s.links.setSnapshot(link(), snapshot({ ...(epic ? { baseRef: EPIC_BRANCH } : {}), ...over }));
  const merging = (mode: "on" | "off" | "preview", intoMain = true) =>
    s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode, config: { intoMain } });
  setPr(opts.pr);
  merging("on");
  return { ...h, s, project, epic, task, link, setPr, merging, why: () => s.tasks.detail(task.id).notMerging };
}

describe("why merge it isn't merging", () => {
  afterEach(() => void vi.useRealTimers());

  it("says nothing of a task that is ready, isn't flagged, or has no open pull request", () => {
    const { s, task, setPr, merging, why } = setup();
    expect(why()).toBeUndefined();
    merging("off");
    expect(why()).toBeDefined();
    s.tasks.update(task.id, { autoMerge: null }, "user");
    expect(why()).toBeUndefined();
    s.tasks.update(task.id, { autoMerge: true }, "user");
    setPr({ state: "closed" });
    expect(why()).toBeUndefined();
  });

  it("says a pull request is another repository's, of an epic's task with no flag too", () => {
    const { s, task, project, why } = setup({ epic: true });
    s.tasks.update(task.id, { autoMerge: null }, "user");
    expect(why()).toBeUndefined();
    // The repository was renamed on GitHub, or the project given another address.
    s.projects.update(project.id, { repository: "github.com/acme/store" });
    expect(why()?.reason).toBe(
      "PR #7 is in github.com/acme/app, but the task's project is github.com/acme/store. Move the task to the project of " +
        "the PR's repository. If the repository was renamed, change the project's address in Settings, or link the PR " +
        "again by its new address",
    );
    expect(renderTaskDetail(s.tasks.detail(task.id), s.projects.get(project.id))).toContain(
      "Not merging yet: PR #7 is in github.com/acme/app",
    );
    // Outside an epic's branch nothing merges without the flag, so there is nothing to say.
    asOwner(() => s.tasks.update(task.id, { targetBranch: "develop" }, "user", { byUser: true }));
    expect(why()).toBeUndefined();
  });

  it("says how a project that is a folder on a machine gets to merge", () => {
    const { s, task, why } = setup();
    const machineId = s.fleet.add({
      instanceId: crypto.randomUUID(),
      name: "engine",
      routes: [{ kind: "socket", deviceId: "device-engine" }],
    }).id;
    const folder = s.projects.create({ title: "Notes", onMachine: { machineId, folder: "/home/me/notes" } });
    asOwner(() => s.tasks.update(task.id, { projectId: folder.id }, "user", { byUser: true }));
    expect(why()?.reason).toBe(
      "PR #7 is in github.com/acme/app, but the task's project, Notes, has no repository. Move the task to the project " +
        "of the PR's repository, or give this one that address in Settings",
    );
  });

  it("names the switch that stops it", () => {
    const { s, merging, why } = setup();
    merging("on", false);
    expect(why()).toEqual({
      reason: "Into main is off for this project in Merge ready PRs",
      setting: "merge_ready_prs",
    });
    merging("off");
    expect(why()).toEqual({ reason: "Merge ready PRs is off for this project", setting: "merge_ready_prs" });
    merging("preview");
    expect(why()).toEqual({
      reason: "Merge ready PRs is in Preview for this project, so it merges nothing",
      setting: "merge_ready_prs",
    });
    merging("on");
    s.sail.setPaused(true);
    expect(why()).toEqual({ reason: "Sail is paused", setting: "pause_sail" });
    s.sail.setPaused(false);
    expect(why()).toBeUndefined();
  });

  it.each<[string, Partial<PrSnapshot>, string]>([
    [
      "a base that isn't the default branch",
      { baseRef: "release/2" },
      "PR #7 goes into release/2, and Sail only merges into main, the default branch",
    ],
    [
      "a fork",
      { isCrossRepository: true },
      "PR #7 comes from a fork; only branches from the repository itself are merged into the default branch",
    ],
    ["a draft", { state: "draft" }, "PR #7 isn't open and ready for review"],
    ["checks still running", { checks: "pending" }, "its checks are pending"],
    ["failing checks", { checks: "failing" }, "its checks are failing"],
    ["a conflict", { mergeable: "conflicting" }, "PR #7 conflicts with main"],
    ["requested changes", { reviewDecision: "changes_requested" }, "a reviewer requested changes on PR #7"],
    ["a missing approval", { reviewDecision: "review_required" }, "it still needs an approving review"],
    ["an account that can't merge", { canMerge: false }, "the signed-in account can't merge it"],
  ])("gives the reason for %s", (_, over, reason) => {
    expect(setup({ pr: over }).why()).toEqual({
      reason,
      setting: null,
      ...(over.baseRef ? { orElse: "change its base" } : {}),
    });
  });

  it("says a base Sail never merges into before a switch, which wouldn't help", () => {
    const { merging, why } = setup({ pr: { baseRef: "release/2" } });
    merging("off");
    expect(why()?.reason).toMatch(/^PR #7 goes into release\/2/);
  });

  it("says nothing of the base while the default branch isn't known", () => {
    const { defaultBranch: _, ...unknown } = snapshot({ baseRef: "release/2" });
    const { s, link, why } = setup();
    s.links.setSnapshot(link(), unknown);
    expect(why()).toBeUndefined();
  });

  it("gives the reason for two open pull requests, a task not in Review, and one no reviewer has read", () => {
    const { s, project, task, why } = setup();
    s.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "on" });
    expect(why()?.reason).toBe("Review PRs hasn't reviewed PR #7 at its head yet");
    const pauseReviews = (error: string) => {
      for (const n of [1, 2, 3]) {
        const candidate = { dedupeKey: `${error}:${n}`, summary: "review", projectId: project.id };
        const run = s.sail.record({ automation: SAIL_REVIEW_PRS, candidate, dryRun: false })!;
        s.sail.start(run.id);
        s.sail.finish(run.id, { status: "failed", error });
      }
    };
    pauseReviews("No reviewer is set up");
    expect(why()?.reason).toBe(
      "Review PRs hasn't reviewed PR #7 at its head yet. Review PRs paused itself in this project after failing several " +
        "times, and waits for the user to resume it",
    );
    s.sail.resumeAutoPause(SAIL_REVIEW_PRS, project.id);
    expect(why()?.reason).toBe("Review PRs hasn't reviewed PR #7 at its head yet");
    // One that lifts itself says when, in a zone the reader can tell.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    pauseReviews("connect ETIMEDOUT 140.82.121.3:443");
    const at = new Date(Date.now() + 30 * 60_000).toISOString().slice(0, 16).replace("T", " ");
    expect(why()?.reason).toContain(
      `Review PRs paused itself in this project after failing several times, and goes on by itself at ${at} UTC, or once ` +
        "the user resumes it",
    );
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    expect(why()?.reason).toBe("it isn't in Review");
    s.links.add(task.id, { value: "https://github.com/acme/app/pull/8" }, "agent");
    expect(why()?.reason).toMatch(/^it has 2 open pull requests linked/);
  });

  it("says when no checks start counting as passing", () => {
    const { why } = setup({
      pr: { checks: "none", headSeenAt: new Date(Date.now() - NO_CHECKS_WAIT_MS / 2).toISOString() },
    });
    expect(why()?.reason).toMatch(/^no checks have reported on PR #7 yet; if none do, that counts as passing at /);
  });

  it("says a merge Sail gave up on at this commit, until a new one", () => {
    const { s, task, link, setPr, why } = setup();
    const run = s.sail.record({
      automation: SAIL_MERGE_EPIC_PRS,
      candidate: { dedupeKey: `main:${link()}:${SHA}`, summary: "merge PR #7", taskId: task.id },
      dryRun: false,
    })!;
    // Under way: it is merging.
    expect(why()).toBeUndefined();
    s.sail.start(run.id);
    s.sail.finish(run.id, { status: "failed", error: "refused", needsAttention: true });
    expect(why()?.reason).toBe("Sail tried to merge PR #7 at its latest commit and couldn't");
    expect(why()?.orElse).toBe("push a fix");
    expect(renderTaskDetail(s.tasks.detail(task.id), undefined)).toContain(
      "couldn't (the user can merge it by hand, or push a fix; never merge it with gh or git yourself)\n",
    );
    setPr({ headOid: SHA.replace("a", "b") });
    expect(why()).toBeUndefined();
  });

  it.each([
    ["into the default branch", false, "main"],
    ["into its epic's branch", true, "merge"],
  ])("says a merge %s waits for the API rate limit, until Sail tries again", (_, epic, prefix) => {
    const { s, task, link, why } = setup({ epic });
    const run = s.sail.record({
      automation: SAIL_MERGE_EPIC_PRS,
      candidate: { dedupeKey: `${prefix}:${link()}:${SHA}`, summary: "merge PR #7", taskId: task.id },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const limit = { host: "github.com", resetAt: retryAt };
    s.sail.finish(run.id, rateLimitDeferral(run, limit, new Date(), { definitionFor: () => GITHUB_HOST }));
    // Nothing to do by hand: no `orElse`.
    expect(why()).toEqual({
      reason: `the API rate limit on github.com ran out, and Sail tries again by itself at ${clockTime(retryAt)}`,
      setting: null,
    });
    s.sail.releaseRateLimited(new Date(Date.parse(retryAt) + 1));
    expect(why()).toBeUndefined();
  });

  it("goes by the epic's branch for a task whose epic delivers through one", () => {
    const { merging, setPr, why } = setup({ epic: true });
    // Into main says nothing about it.
    merging("on", false);
    expect(why()).toBeUndefined();
    setPr({ checks: "pending" });
    expect(why()).toEqual({ reason: "its checks are pending", setting: null });
    setPr({ reviewDecision: "review_required" });
    expect(why()?.reason).toBe("it still needs an approving review");
    setPr({ baseRef: "main" });
    expect(why()?.reason).toBe(
      `PR #7 goes into main, but its epic delivers through ${EPIC_BRANCH}. Change its base to that`,
    );
    setPr();
    merging("off");
    expect(why()).toEqual({ reason: "Merge ready PRs is off for this project", setting: "merge_ready_prs" });
  });

  describe("for a task with a target branch", () => {
    const develop = { target: "develop", pr: { baseRef: "develop" } };

    it("doesn't need Into main, only the automation", () => {
      const { merging, why } = setup(develop);
      merging("on", false);
      expect(why()).toBeUndefined();
      merging("off");
      expect(why()).toEqual({ reason: "Merge ready PRs is off for this project", setting: "merge_ready_prs" });
    });

    it("says a PR into another branch, before a switch, which wouldn't help", () => {
      const { merging, why } = setup({ target: "develop", pr: { baseRef: "main" } });
      merging("off");
      expect(why()).toEqual({
        reason: "PR #7 goes into main, but its target branch is develop. Change its base to that",
        setting: null,
      });
    });

    it("says it waits for Into main when the target is the default branch, or may be", () => {
      const { merging, setPr, why } = setup({ target: "main" });
      merging("on", false);
      expect(why()).toEqual({
        reason: "Into main is off for this project in Merge ready PRs, and main is the default branch",
        setting: "merge_ready_prs",
      });
      setPr({ defaultBranch: undefined });
      expect(why()?.reason).toMatch(/, and the board hasn't read yet whether main is the default branch$/);
      merging("on");
      expect(why()).toBeUndefined();
    });

    it("says when the branch was deleted, which closed the PR", () => {
      const { s, task, setPr, why } = setup(develop);
      setPr({ baseRef: "develop", state: "closed" });
      expect(why()).toBeUndefined();
      setPr({ baseRef: "develop", state: "closed", baseRefGone: true });
      expect(why()?.reason).toMatch(/^PR #7 was closed, as develop, which it went into, was deleted\. Choose another/);
      // Chosen another: what became of the old one is no longer the reason.
      asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
      expect(why()).toBeUndefined();
    });

    it("says the branch became another open task's own", () => {
      const { s, project, why } = setup(develop);
      const other = ownersTask(s, {
        projectId: project.id,
        title: "Other",
        plan,
        links: [{ value: "https://github.com/acme/app/pull/8" }],
      });
      const link = s.tasks.summary(other.id).links.find((l) => l.kind === "pr")!;
      s.links.setSnapshot(link.id, snapshot({ headRef: "develop" }));
      expect(why()?.reason).toBe(
        `develop is the branch #${other.number}'s own work is on, and that task is still open`,
      );
    });
  });

  it("says whose setting stops it when it isn't the one for all projects", () => {
    const { s, epic, project, why } = setup({ epic: true });
    const set = (kind: "board" | "project" | "epic", id: string | null, mode: "on" | "off" | "preview" | "inherit") =>
      s.sail.setScope(kind, id, SAIL_MERGE_EPIC_PRS, { mode }, kind === "epic" ? project.id : undefined);
    set("project", project.id, "inherit");
    set("board", null, "off");
    expect(why()?.reason).toBe("Merge ready PRs is off");
    set("board", null, "on");
    expect(why()).toBeUndefined();
    set("project", project.id, "off");
    expect(why()?.reason).toBe("Merge ready PRs is off for this project");
    set("project", project.id, "inherit");
    set("epic", epic!.id, "preview");
    expect(why()?.reason).toBe("Merge ready PRs is in Preview for its epic, so it merges nothing");
  });

  it("names the project's own setting when the one for all projects is off too", () => {
    const { s, project, merging, why } = setup();
    const board = (mode: "on" | "off", intoMain: boolean) =>
      s.sail.setScope("board", null, SAIL_MERGE_EPIC_PRS, { mode, config: { intoMain } });
    board("off", false);
    merging("off");
    expect(why()?.reason).toBe("Merge ready PRs is off for this project");
    merging("on", false);
    expect(why()?.reason).toBe("Into main is off for this project in Merge ready PRs");
    board("on", true);
    expect(why()?.reason).toBe("Into main is off for this project in Merge ready PRs");
    board("on", false);
    s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode: "inherit", config: {} });
    expect(why()?.reason).toBe("Into main is off in Merge ready PRs");
  });

  it("tells agents, and that a switch doesn't hold merge_task_pr back", () => {
    const { s, task, merging, setPr } = setup();
    const text = () => renderTaskDetail(s.tasks.detail(task.id), undefined);
    expect(text()).not.toMatch(/merging (yet|it):/);
    setPr({ checks: "pending" });
    expect(text()).toContain("\nNot merging yet: its checks are pending\n");
    // Merging by hand is the user's alone, so an agent isn't told to.
    setPr({ baseRef: "release/2" });
    expect(text()).toContain(
      "the default branch (the user can merge it by hand, or change its base; never merge it with gh or git yourself)\n",
    );
    expect(text()).not.toContain("Merge it yourself");
    setPr();
    merging("on", false);
    expect(text()).toContain(
      "\nSail isn't merging it: Into main is off for this project in Merge ready PRs (only the user can change that; merge_task_pr doesn't need it)\n",
    );
  });
});
