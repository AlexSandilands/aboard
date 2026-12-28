import { asOwner } from "../../test/signIn.ts";
import {
  checkFlags,
  NO_CHECKS_WAIT_MS,
  NO_CI_WAIT_MS,
  SAIL_MERGE_EPIC_PRS,
  type PrSnapshot,
  type TaskLink,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../../errors.ts";
import type { TargetMergeInput } from "../../integrations/git/gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../../integrations/git/gitHosts.ts";
import { mergeTaskPr } from "../../integrations/git/mergeTaskPr.ts";
import { MergeTargetError } from "../../integrations/git/prMerge.ts";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { NO_BASE_MERGE_CHECK, NO_RUNNER } from "../types.ts";
import { MERGE_RETRY_MS } from "../mergeGate.ts";
import { mergeEpicPrs } from "./mergeEpicPrs.ts";
import { ownersTask } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan = { phases: [{ title: "Do", steps: [{ title: "it", status: "done" as const }] }] };
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";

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
  headOid: SHA_A,
  canMerge: true,
  mergeMethods: ["squash"],
  ...over,
});

const engines: SailEngine[] = [];
let clock = Date.parse("2026-11-07T12:00:00Z");
/** Moves the clock on, so a read after a merge is later than it, as it is for real. */
const tick = () => vi.setSystemTime((clock += 1000));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  tick();
});
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup() {
  const merged: Array<{ linkId: string; input: TargetMergeInput }> = [];
  const reread: string[] = [];
  let mergeError: Error | null = null;
  /** The repository's default branch on the host now, which the stored snapshots may not know yet. */
  let hostDefault = "main";
  /** Runs on a failed merge before it throws, as the real one's refresh of the link does. */
  let onFail: ((link: TaskLink) => void) | null = null;
  const h = createTestHarness({ integrations: { automations: [mergeEpicPrs] } });
  const s = h.services;
  // The real mergeTaskPr, over a fake host merge: what Into main calls in the app.
  const merges = {
    mergeIntoTarget: async (link: TaskLink, { stillAllowed, ...input }: TargetMergeInput) => {
      // As the host does, after its last read, with the default branch as it has it then.
      stillAllowed?.(input.base === hostDefault);
      merged.push({ linkId: link.id, input });
      if (mergeError) {
        onFail?.(link);
        throw mergeError;
      }
      tick();
      s.links.setSnapshot(link.id, snapshot({ state: "merged", headOid: input.headOid, baseRef: input.base }));
    },
  };
  const gitHosts: GitHostActions = {
    ...NO_GIT_HOSTS,
    mergeAutoMergeTask: (taskId, input, actor) =>
      mergeTaskPr(
        { services: s, merges, hosts: { resolve: async () => null, forHost: () => null } },
        taskId,
        input,
        actor,
      ),
    rereadPr: async (link) => {
      reread.push(link.id);
      tick();
      const current = s.links.get(link.id);
      if (current.kind === "pr" && current.snapshot)
        s.links.setSnapshot(link.id, { ...current.snapshot, title: `${current.snapshot.title} ` });
    },
  };
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner: NO_RUNNER,
    gitHosts,
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const flaggedTask = (n: number, over: { autoMerge?: boolean; epicId?: string; targetBranch?: string } = {}) => {
    const task = ownersTask(s, {
      projectId: project.id,
      title: `Task ${n}`,
      plan,
      ...(over.epicId ? { epicId: over.epicId } : {}),
      links: [{ value: `https://github.com/acme/app/pull/${n}` }],
    });
    s.tasks.update(task.id, { autoReview: false, autoMerge: over.autoMerge ?? true }, "user");
    if (over.targetBranch) asOwner(() => s.tasks.update(task.id, { targetBranch: over.targetBranch! }, "user"));
    s.tasks.move(task.id, { status: "review" }, "agent");
    return task;
  };
  const linkOf = (taskId: string) => s.tasks.summary(taskId).links.find((l) => l.kind === "pr")!.id;
  const setPr = (taskId: string, over: Partial<PrSnapshot> = {}) => s.links.setSnapshot(linkOf(taskId), snapshot(over));
  const pass = async () => {
    tick();
    await engine.pass();
    await engine.idle();
  };
  const turnOn = (intoMain = true) =>
    s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode: "on", config: { intoMain } });
  const runs = (taskId: string) => s.sail.runsForTask(taskId).filter((r) => r.automation === SAIL_MERGE_EPIC_PRS);
  return {
    ...h,
    s,
    engine,
    project,
    flaggedTask,
    linkOf,
    setPr,
    pass,
    turnOn,
    runs,
    merged,
    reread,
    renameDefault: (name: string) => (hostDefault = name),
    failMerge: (e: Error | null, refresh: ((link: TaskLink) => void) | null = null) => {
      mergeError = e;
      onFail = refresh;
    },
  };
}

describe("Merge ready PRs: Into main", () => {
  it("merges a flagged task's ready PR into main through merge_task_pr's path, and the task goes Done", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4);
    setPr(task.id);
    turnOn();
    await pass();
    expect(merged).toEqual([{ linkId: linkOf(task.id), input: { base: "main", headOid: SHA_A, method: "squash" } }]);
    expect(runs(task.id)[0]).toMatchObject({
      status: "succeeded",
      dedupeKey: `main:${linkOf(task.id)}:${SHA_A}`,
      summary: "Merged PR #4 into main (squash)",
    });
    expect(s.tasks.summary(task.id).status).toBe("done");
    const notes = s.tasks.detail(task.id).events.filter((e) => e.type === "note");
    expect(JSON.stringify(notes)).toContain("with Sail's Merge ready PRs: this task never checks with the user");
    await pass();
    expect(merged).toHaveLength(1);
  });

  it("is off by default: with the automation on but Into main off, a flagged task's PR isn't merged", async () => {
    const { s, flaggedTask, setPr, pass, project, runs, merged } = setup();
    const task = flaggedTask(4);
    setPr(task.id);
    s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode: "on" });
    await pass();
    expect(merged).toEqual([]);
    expect(runs(task.id)).toEqual([]);
  });

  it("follows an epic's own Into main over the project's", async () => {
    const { s, project, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Billing" }, [], "user");
    const task = flaggedTask(4, { epicId: epic.id });
    setPr(task.id);
    turnOn();
    s.sail.setScope("epic", epic.id, SAIL_MERGE_EPIC_PRS, { config: { intoMain: false } }, project.id);
    await pass();
    expect(merged).toEqual([]);
    expect(runs(task.id)).toEqual([]);
    s.sail.setScope("epic", epic.id, SAIL_MERGE_EPIC_PRS, { mode: "inherit", config: {} }, project.id);
    await pass();
    expect(merged).toHaveLength(1);
  });

  it("merges only a task that never checks with the user, as the choice is when it is ready", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4, { autoMerge: false });
    setPr(task.id);
    turnOn();
    for (const choice of ["before_merge", "mockup_first", "with_epic"] as const) {
      s.tasks.update(task.id, checkFlags(choice), "user");
      await pass();
      expect(merged).toEqual([]);
      expect(runs(task.id)).toEqual([]);
    }
    // After the pick, the user may let the build merge by itself.
    s.tasks.update(task.id, checkFlags("never"), "user");
    await pass();
    expect(merged).toHaveLength(1);
  });

  it("merges a PR without checks as its 10 minutes end, not at the next tick", async () => {
    vi.useFakeTimers({ now: clock });
    const { engine, flaggedTask, setPr, turnOn, merged } = setup();
    turnOn();
    setPr(flaggedTask(4).id, { checks: "none" });
    engine.start();
    await vi.advanceTimersByTimeAsync(NO_CHECKS_WAIT_MS - 10);
    expect(merged).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(merged).toHaveLength(1);
  });

  it("merges a PR without checks after 10 minutes, or 1 where the repository has no CI", async () => {
    const { flaggedTask, linkOf, setPr, pass, turnOn, merged } = setup();
    turnOn();
    const unknown = flaggedTask(4);
    const noCi = flaggedTask(5);
    const read = () => {
      setPr(unknown.id, { checks: "none" });
      setPr(noCi.id, { checks: "none", noCi: true });
    };
    read();
    await pass();
    expect(merged).toEqual([]);
    vi.setSystemTime((clock += NO_CI_WAIT_MS));
    read();
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(noCi.id)]);
    vi.setSystemTime((clock += NO_CHECKS_WAIT_MS));
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(noCi.id), linkOf(unknown.id)]);
  });

  it("waits while it isn't reviewed, changes are requested, checks are red, it conflicts or GitHub hasn't said", async () => {
    const { s, db, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4);
    turnOn();
    for (const over of [
      { reviewDecision: "changes_requested" as const },
      { checks: "failing" as const },
      { checks: "pending" as const },
      { mergeable: "conflicting" as const },
      { mergeable: "unknown" as const },
      { state: "draft" as const },
    ]) {
      setPr(task.id, over);
      await pass();
    }
    expect(merged).toEqual([]);
    // Green and clean, but its local review is still going: on the machine the task is on, Cortex keeping no folder.
    const machine = s.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d-1" }],
    });
    createRepos(db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
    s.reviews.openRound(task.id, { trigger: "manual", actor: "user", force: true });
    setPr(task.id);
    await pass();
    expect(merged).toEqual([]);
    expect(runs(task.id)).toEqual([]);
  });

  it("re-checks before merging: a head that moved since the check is skipped, and the new head merges", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4);
    setPr(task.id);
    turnOn();
    const check = await mergeEpicPrs.check({
      services: s,
      engine: s.sail.engine(),
      now: new Date(),
      projects: [{ project: s.projects.get(task.projectId), config: { intoMain: true }, dryRun: false }],
      board: null,
      dryRun: false,
    });
    const candidate = check.find((c) => c.taskId === task.id)!;
    setPr(task.id, { headOid: SHA_B });
    const run = s.sail.record({ automation: SAIL_MERGE_EPIC_PRS, candidate, dryRun: false })!;
    const result = await mergeEpicPrs.act(candidate, {
      services: s,
      runner: NO_RUNNER,
      gitHosts: { ...NO_GIT_HOSTS, mergeAutoMergeTask: () => Promise.reject(new Error("must not merge")) },
      baseMergeCheck: NO_BASE_MERGE_CHECK,
      engine: s.sail.engine(),
      boardUrl: "",
      config: { intoMain: true },
      run,
      actor: "sail",
      update: () => {},
    });
    expect(result).toMatchObject({ status: "skipped", summary: "PR #4 moved on before the merge" });
    s.sail.start(run.id);
    s.sail.finish(run.id, result);
    turnOn();
    await pass();
    expect(merged.map((m) => m.input.headOid)).toEqual([SHA_B]);
    expect(runs(task.id)[0]).toMatchObject({ status: "succeeded", dedupeKey: `main:${linkOf(task.id)}:${SHA_B}` });
  });

  it("merges one PR at a time per repository, and the next only once it has been read again after the merge", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, merged, reread } = setup();
    const first = flaggedTask(4);
    const second = flaggedTask(5);
    setPr(first.id);
    setPr(second.id, { headOid: SHA_B });
    turnOn();
    await pass();
    // #4 first (lower number); #5's PR was read again right after, so the next pass may take it.
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(first.id)]);
    expect(reread).toEqual([linkOf(second.id)]);
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(first.id), linkOf(second.id)]);
    expect(s.tasks.summary(second.id).status).toBe("done");
  });

  it("holds a PR not read since the last merge into main, and puts a task blocked by another flagged one after it", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, merged } = setup();
    const blocked = flaggedTask(4);
    const blocker = flaggedTask(5);
    s.tasks.update(blocked.id, { addBlockedBy: [blocker.id] }, "user");
    setPr(blocked.id);
    setPr(blocker.id, { headOid: SHA_B });
    // Another PR merged into main by hand, after both were last read.
    const other = flaggedTask(6);
    s.tasks.update(other.id, { autoMerge: false }, "user");
    setPr(other.id);
    tick();
    setPr(other.id, { state: "merged" });
    turnOn();
    await pass();
    expect(merged).toEqual([]);
    tick();
    setPr(blocker.id, { headOid: SHA_B, title: "read again" });
    setPr(blocked.id, { title: "read again" });
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(blocker.id)]);
  });

  it("waits, flagging nothing, while a PR only needs an approving review, and merges it once approved", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged, linkOf } = setup();
    const task = flaggedTask(4);
    setPr(task.id, { reviewDecision: "review_required", mergeState: "blocked", unresolvedThreads: 2 });
    turnOn();
    await pass();
    await pass();
    expect(merged).toEqual([]);
    expect(runs(task.id)).toEqual([]);
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    setPr(task.id, { reviewDecision: "approved" });
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(task.id)]);
  });

  it("waits, flagging nothing, when the host refuses a merge for want of an approval its read didn't show", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged, failMerge } = setup();
    const task = flaggedTask(4);
    setPr(task.id, { updatedAt: "2026-11-01T10:00:00Z" });
    turnOn();
    failMerge(new AppError("VALIDATION", "At least 1 approving review is required by reviewers with write access."));
    await pass();
    await pass();
    expect(merged).toHaveLength(1);
    expect(runs(task.id)).toEqual([
      expect.objectContaining({
        status: "skipped",
        needsAttention: false,
        output: expect.objectContaining({ approval: true }),
      }),
    ]);
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    failMerge(null);
    setPr(task.id, { updatedAt: "2026-11-01T11:00:00Z", reviewDecision: "approved" });
    await pass();
    expect(merged).toHaveLength(2);
    expect(s.tasks.summary(task.id).status).toBe("done");
  });

  it("doesn't flag the host's blocked refusal when the refreshed PR turns out to need an approval", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged, failMerge } = setup();
    const task = flaggedTask(4);
    setPr(task.id);
    turnOn();
    // The real refusal before the merge, and its refresh showing what GitHub now says.
    failMerge(
      new AppError(
        "VALIDATION",
        "GitHub says the PR can't be merged yet (BLOCKED): a branch rule such as a required approval or an up-to-date branch isn't met",
      ),
      (link) => s.links.setSnapshot(link.id, snapshot({ reviewDecision: "review_required", mergeState: "blocked" })),
    );
    await pass();
    await pass();
    expect(merged).toHaveLength(1);
    expect(runs(task.id)).toEqual([
      expect.objectContaining({
        status: "skipped",
        needsAttention: false,
        summary: expect.stringContaining("it still needs an approving review"),
      }),
    ]);
    expect(s.tasks.summary(task.id).attention).toEqual([]);
  });

  it("flags a task only the user can unblock once per head, and nothing is tried", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    // Can't merge, even while it also needs an approval: the approval mustn't hide what only the user can fix.
    const cantMerge = flaggedTask(4);
    setPr(cantMerge.id, { canMerge: false, reviewDecision: "review_required", mergeState: "blocked" });
    const fork = flaggedTask(5);
    setPr(fork.id, { isCrossRepository: true });
    const twoPrs = flaggedTask(6);
    s.links.add(twoPrs.id, { value: "https://github.com/acme/app/pull/66" }, "agent");
    for (const link of s.tasks.summary(twoPrs.id).links) s.links.setSnapshot(link.id, snapshot());
    // Of a repository whose branches and Into main switch this project says nothing about.
    const moved = flaggedTask(8);
    setPr(moved.id);
    const elsewhere = s.projects.create({ title: "Other", repository: "github.com/acme/other" });
    s.sail.setScope("project", elsewhere.id, SAIL_MERGE_EPIC_PRS, { mode: "on", config: { intoMain: true } });
    asOwner(() => s.tasks.update(moved.id, { projectId: elsewhere.id }, "user", { byUser: true }));
    // General names no repository, so it goes by the board's Into main, which this one's project may have off.
    const toGeneral = flaggedTask(9);
    setPr(toGeneral.id);
    s.sail.setScope("board", null, SAIL_MERGE_EPIC_PRS, { mode: "on", config: { intoMain: true } });
    asOwner(() => s.tasks.update(toGeneral.id, { projectId: s.projects.general().id }, "user", { byUser: true }));
    turnOn();
    await pass();
    await pass();
    expect(merged).toEqual([]);
    const reasons: Array<[string, string]> = [
      [cantMerge.id, "the signed-in account can't merge it"],
      [fork.id, "comes from a fork"],
      [twoPrs.id, "it has 2 open pull requests linked"],
      [moved.id, "is in github.com/acme/app, but the task's project is github.com/acme/other"],
      [toGeneral.id, "is in github.com/acme/app, but the task's project, General, has no repository"],
    ];
    for (const [id, reason] of reasons) {
      expect(runs(id)).toEqual([
        expect.objectContaining({
          status: "skipped",
          needsAttention: true,
          summary: expect.stringContaining(`won't merge #${s.tasks.summary(id).number} by itself: `),
        }),
      ]);
      expect(runs(id)[0]!.summary).toContain(reason);
      expect(s.tasks.summary(id).attention.length).toBeGreaterThan(0);
    }
  });

  it("tries a race again, and flags a merge the host keeps refusing or a target it may never merge into", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, failMerge } = setup();
    const task = flaggedTask(4);
    setPr(task.id);
    turnOn();
    failMerge(new AppError("CONFLICT", "The PR moved on to abc1234 since it was checked"));
    await pass();
    expect(runs(task.id)[0]).toMatchObject({ status: "skipped", output: { retry: true } });
    // Not with every pass that comes meanwhile, nor does another PR there go before it.
    const next = flaggedTask(6);
    setPr(next.id);
    await pass();
    await pass();
    expect(runs(task.id)).toHaveLength(1);
    expect(runs(next.id)).toEqual([]);
    setPr(next.id, { checks: "failing" });
    vi.setSystemTime((clock += MERGE_RETRY_MS));
    // A refusal the refreshed PR doesn't explain (it still reads ready). The host's own BLOCKED refusal refreshes to a
    // blocked PR, which the gate waits on silently, as it does before any merge is tried.
    failMerge(
      new AppError("VALIDATION", "Repository rule violations found: changes must be made through a merge queue"),
    );
    await pass();
    expect(runs(task.id)[0]).toMatchObject({
      status: "skipped",
      needsAttention: true,
      summary: expect.stringMatching(/^Ready to merge into main: .* Merge it yourself\.$/),
    });
    await pass();
    expect(runs(task.id)).toHaveLength(2);

    const other = flaggedTask(5);
    setPr(other.id, { baseRef: "release/1" });
    failMerge(new MergeTargetError("The PR targets release/1, not the default branch (main)"));
    await pass();
    expect(runs(other.id)[0]).toMatchObject({ status: "failed", needsAttention: true });
    expect(s.tasks.summary(other.id).status).toBe("review");
  });
});

describe("Merge ready PRs: into a target branch", () => {
  it("merges a flagged task into its own target with Into main off, and the task goes Done", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    setPr(task.id, { baseRef: "develop" });
    turnOn(false);
    await pass();
    expect(merged).toEqual([{ linkId: linkOf(task.id), input: { base: "develop", headOid: SHA_A, method: "squash" } }]);
    expect(runs(task.id)[0]).toMatchObject({ status: "succeeded", summary: "Merged PR #4 into develop (squash)" });
    expect(s.tasks.summary(task.id).status).toBe("done");
  });

  it("merges into the project's default target the same way, and never without the task's own flag", async () => {
    const { s, project, flaggedTask, linkOf, setPr, pass, turnOn, merged } = setup();
    asOwner(() => s.projects.update(project.id, { targetBranch: "develop" }));
    const off = flaggedTask(4, { autoMerge: false });
    const on = flaggedTask(5);
    setPr(off.id, { baseRef: "develop" });
    setPr(on.id, { baseRef: "develop" });
    turnOn(false);
    await pass();
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(on.id)]);
  });

  it("needs the automation on, and does nothing in Preview", async () => {
    const { s, project, flaggedTask, setPr, pass, merged } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    setPr(task.id, { baseRef: "develop" });
    await pass();
    s.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, { mode: "preview", config: { intoMain: true } });
    await pass();
    expect(merged).toEqual([]);
  });

  it("needs Into main for the default branch, by name or by the project, and while its name isn't known", async () => {
    const { s, project, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    const byName = flaggedTask(4, { targetBranch: "main" });
    setPr(byName.id);
    const unread = flaggedTask(5, { targetBranch: "develop" });
    setPr(unread.id, { baseRef: "develop", defaultBranch: undefined });
    turnOn(false);
    await pass();
    asOwner(() => s.projects.update(project.id, { targetBranch: "main" }));
    const byProject = flaggedTask(6);
    setPr(byProject.id);
    await pass();
    expect(merged).toEqual([]);
    expect([byName, unread, byProject].flatMap((t) => runs(t.id))).toEqual([]);
    turnOn(true);
    await pass();
    await pass();
    await pass();
    expect(merged.map((m) => m.input.base).sort((a, b) => a.localeCompare(b))).toEqual(["develop", "main", "main"]);
  });

  it("asks for Into main when the target became the default branch since the PR was read", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, runs, merged, renameDefault } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    setPr(task.id, { baseRef: "develop" });
    turnOn(false);
    renameDefault("develop");
    await pass();
    expect(merged).toEqual([]);
    expect(runs(task.id)[0]).toMatchObject({
      status: "skipped",
      summary: expect.stringContaining("Into main is off for"),
      output: { recheck: true },
    });
    expect(s.tasks.summary(task.id).status).toBe("review");
    // Nothing is used up: with Into main on it merges at the same commit.
    turnOn(true);
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(task.id)]);
  });

  it("doesn't merge a PR into another branch than the target, and says so once", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, runs, merged } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    turnOn(true);
    for (const base of ["main", "feat/other"]) {
      setPr(task.id, { baseRef: base });
      await pass();
      await pass();
      expect(runs(task.id)[0]!.summary).toContain(
        `Ready to merge into develop, but Sail won't merge #${task.number} by itself: PR #4 goes into ${base}, but its target branch is develop. Change its base to that.`,
      );
    }
    expect(runs(task.id)).toHaveLength(2);
    expect(merged).toEqual([]);
    expect(s.tasks.summary(task.id).status).toBe("review");
  });

  it("stops when the target is changed after the PR was opened, until the PR goes there", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, merged } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    setPr(task.id, { baseRef: "develop" });
    asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
    turnOn(true);
    await pass();
    expect(merged).toEqual([]);
    setPr(task.id, { baseRef: "release/4" });
    await pass();
    expect(merged.map((m) => m.input.base)).toEqual(["release/4"]);
  });

  it("doesn't merge into a branch another open task's own work is on, or one that was deleted", async () => {
    const { s, flaggedTask, linkOf, setPr, pass, turnOn, merged } = setup();
    const other = flaggedTask(5, { autoMerge: false });
    const task = flaggedTask(4, { targetBranch: "develop" });
    turnOn(true);
    setPr(task.id, { baseRef: "develop", baseRefGone: true });
    await pass();
    // The branch was nobody's when it was chosen, and is another task's now.
    setPr(other.id, { headRef: "develop" });
    setPr(task.id, { baseRef: "develop" });
    await pass();
    expect(merged).toEqual([]);
    setPr(other.id, { state: "merged", headRef: "develop" });
    expect(s.tasks.summary(other.id).status).toBe("done");
    tick();
    setPr(task.id, { baseRef: "develop", title: "read again" });
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(task.id)]);
  });

  it("takes a task out of its epic's branch when it has a target of its own, by its own flag", async () => {
    const { s, project, flaggedTask, linkOf, setPr, pass, turnOn, merged } = setup();
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Billing" }, [], "user");
    s.tasks.setDelivery(epic.id, "integration", "epic/1-billing", "user");
    const unflagged = flaggedTask(4, { epicId: epic.id, targetBranch: "develop", autoMerge: false });
    const flagged = flaggedTask(5, { epicId: epic.id, targetBranch: "develop" });
    setPr(unflagged.id, { baseRef: "develop" });
    setPr(flagged.id, { baseRef: "develop" });
    turnOn(false);
    await pass();
    await pass();
    expect(merged.map((m) => m.linkId)).toEqual([linkOf(flagged.id)]);
  });

  it("never merges a head pushed after the check", async () => {
    const { s, flaggedTask, setPr, pass, turnOn, merged, failMerge, runs } = setup();
    const task = flaggedTask(4, { targetBranch: "develop" });
    setPr(task.id, { baseRef: "develop" });
    turnOn(false);
    // The host's read just before the merge finds the new head, and its refresh stores it, with its checks running.
    failMerge(new AppError("CONFLICT", "The PR moved on to b2c3d4e since it was checked"), (link) =>
      s.links.setSnapshot(link.id, snapshot({ baseRef: "develop", headOid: SHA_B, checks: "pending" })),
    );
    await pass();
    await pass();
    expect(merged.map((m) => m.input.headOid)).toEqual([SHA_A]);
    expect(runs(task.id)[0]).toMatchObject({ status: "skipped" });
    expect(s.tasks.summary(task.id).status).toBe("review");
  });

  describe("with local review on and Review PRs off", () => {
    /** A flagged task whose local review of `headSha` came back clean, its PR at SHA_A. */
    const locallyReviewed = (headSha: string | undefined, targetBranch: string | null = "develop") => {
      const t = setup();
      const task = t.flaggedTask(4, targetBranch ? { targetBranch } : {});
      const machine = t.s.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d-1" }],
      });
      createRepos(t.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
      t.s.tasks.update(task.id, { autoReview: true }, "user");
      const review = (sha: string | undefined) => {
        const { round } = t.s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" });
        t.s.reviews.submit(task.id, { round, ...(sha ? { headSha: sha } : {}), findings: [] }, "reviewer");
      };
      review(headSha);
      t.setPr(task.id, { baseRef: targetBranch ?? "main" });
      t.turnOn(true);
      return { ...t, task, review };
    };

    it("merges the commit the local review read", async () => {
      const { pass, merged } = locallyReviewed(SHA_A.slice(0, 10));
      await pass();
      expect(merged.map((m) => m.input)).toMatchObject([{ base: "develop", headOid: SHA_A }]);
    });

    it("waits after a push, until the new commit is reviewed", async () => {
      const { task, setPr, pass, merged, review } = locallyReviewed(SHA_A);
      setPr(task.id, { baseRef: "develop", headOid: SHA_B });
      await pass();
      await pass();
      expect(merged).toEqual([]);
      review(SHA_B);
      tick();
      setPr(task.id, { baseRef: "develop", headOid: SHA_B, title: "read again" });
      await pass();
      expect(merged.map((m) => m.input.headOid)).toEqual([SHA_B]);
    });

    it("waits when the review was of the change against another branch", async () => {
      const { s, task, setPr, pass, merged, review } = locallyReviewed(SHA_A);
      asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
      setPr(task.id, { baseRef: "release/4" });
      await pass();
      expect(merged).toEqual([]);
      review(SHA_A);
      tick();
      setPr(task.id, { baseRef: "release/4", title: "read again" });
      await pass();
      expect(merged.map((m) => m.input.base)).toEqual(["release/4"]);
    });

    it("waits when the review didn't say what it read", async () => {
      const { pass, merged } = locallyReviewed(undefined);
      await pass();
      expect(merged).toEqual([]);
    });

    it("counts no review of the old branch submitted after a new one was asked for", async () => {
      const { s, task, setPr, pass, merged } = locallyReviewed(SHA_A);
      const { round } = s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" });
      asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
      setPr(task.id, { baseRef: "release/4" });
      const next = s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" });
      expect(next.round).toBe(round + 1);
      expect(() => s.reviews.submit(task.id, { round, headSha: SHA_A, findings: [] }, "first")).toThrow(/was replaced/);
      await pass();
      expect(merged).toEqual([]);
      s.reviews.submit(task.id, { round: next.round, headSha: SHA_A, findings: [] }, "second");
      tick();
      setPr(task.id, { baseRef: "release/4", title: "read again" });
      await pass();
      expect(merged.map((m) => m.input.base)).toEqual(["release/4"]);
    });

    it("doesn't count a late review that names no round as one of the change against the new branch", async () => {
      const { s, task, setPr, pass, merged, review } = locallyReviewed(SHA_A);
      asOwner(() => s.tasks.update(task.id, { targetBranch: "release/4" }, "user", { byUser: true }));
      setPr(task.id, { baseRef: "release/4" });
      s.settings.update({ reviewMaxRounds: 5 });
      // The round for the new branch came back without its commit, then the first reviewer's review comes in.
      review(undefined);
      const late = s.reviews.submit(task.id, { headSha: SHA_A, findings: [] }, "first");
      expect(late).toMatchObject({ status: "submitted", headSha: SHA_A, roundNamed: false });
      await pass();
      expect(merged).toEqual([]);
      review(SHA_A);
      // Nor does another late one take back what a review that named its round said.
      s.reviews.submit(task.id, { findings: [] }, "first");
      tick();
      setPr(task.id, { baseRef: "release/4", title: "read again" });
      await pass();
      expect(merged.map((m) => m.input.base)).toEqual(["release/4"]);
    });

    it("waits for a first review also while the task is on no machine to have one", async () => {
      for (const takenBack of [false, true]) {
        const { s, db, flaggedTask, setPr, pass, turnOn, merged } = setup();
        const task = flaggedTask(4, { targetBranch: "develop" });
        if (takenBack) {
          const machine = s.fleet.add({
            instanceId: "engine-1",
            name: "engine",
            routes: [{ kind: "socket", deviceId: "d-1" }],
          });
          const { holds } = createRepos(db);
          holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
          holds.delete(task.id);
        }
        s.tasks.update(task.id, { autoReview: true }, "user");
        expect(s.reviews.effectiveAutoReview(task.id)).toBe(false);
        setPr(task.id, { baseRef: "develop" });
        turnOn(true);
        await pass();
        expect(merged).toEqual([]);
        // Switched off for the task, nothing waits for one.
        s.tasks.update(task.id, { autoReview: false }, "user");
        await pass();
        expect(merged).toHaveLength(1);
      }
    });

    it("asks nothing new of a task with no target", async () => {
      const { pass, merged } = locallyReviewed(undefined, null);
      await pass();
      expect(merged.map((m) => m.input.base)).toEqual(["main"]);
    });
  });
});
