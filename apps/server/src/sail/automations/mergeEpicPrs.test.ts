import {
  checkFlags,
  NO_CHECKS_WAIT_MS,
  NO_CI_WAIT_MS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_REVIEW_PRS,
  prReviewDedupeKey,
  type PrReviewRunOutput,
  type PrSnapshot,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EpicMergeInput, EpicPrInput } from "../../integrations/git/gitHost.ts";
import { AlreadyMergedError, checkSailMergeTarget, MergeTargetError } from "../../integrations/git/prMerge.ts";
import { AppError } from "../../errors.ts";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../../integrations/git/gitHosts.ts";
import { NO_BASE_MERGE_CHECK, NO_RUNNER } from "../types.ts";

import { MERGE_RETRY_MS } from "../mergeGate.ts";
import { epicPrBody, epicPrTitle, MERGE_ATTEMPTS, mergeEpicPrs, parseConventionalHeader } from "./mergeEpicPrs.ts";
import { reviewPrs } from "./reviewPrs.ts";
import { asOwner } from "../../test/signIn.ts";
import { ownersTask } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan = { phases: [{ title: "Do", steps: [{ title: "it", status: "done" as const }] }] };
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";
const BRANCH = "epic/1-checkout";

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "open",
  title: "Add the thing",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headRef: "feat/thing",
  baseRef: BRANCH,
  defaultBranch: "main",
  updatedAt: null,
  headOid: SHA_A,
  ...over,
});

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup() {
  const merges: Array<{ linkId: string; input: EpicMergeInput }> = [];
  const opened: EpicPrInput[] = [];
  const bodies: Array<{ number: number; body: string }> = [];
  let mergeError: Error | null = null;
  let openError: Error | null = null;
  const h = createTestHarness({ integrations: { automations: [reviewPrs, mergeEpicPrs] } });
  const s = h.services;
  /** Runs on a failed merge before it throws, as the real one's refresh of the link does. */
  let onFail: (() => void) | null = null;
  const gitHosts: GitHostActions = {
    ...NO_GIT_HOSTS,
    mergeIntoEpicBranch: async (link, input) => {
      merges.push({ linkId: link.id, input });
      if (mergeError) {
        onFail?.();
        throw mergeError;
      }
      // As the real one: the refreshed snapshot says merged, which moves the task to Done.
      s.links.setSnapshot(
        link.id,
        snapshot({
          state: "merged",
          headOid: input.headOid,
          baseRef: input.base,
          mergedAt: new Date().toISOString(),
          title: ("snapshot" in link ? link.snapshot?.title : undefined) ?? undefined,
        }),
      );
      return { method: "merge" };
    },
    ensureEpicPr: async (input) => {
      opened.push(input);
      if (openError) throw openError;
      return { number: 90, url: "https://github.com/acme/app/pull/90", created: true };
    },
    setPrBody: async (ref, body) => {
      bodies.push({ number: ref.number, body });
    },
  };
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner: NO_RUNNER,
    gitHosts,
    // A Cortex has no folder to run git in (withoutComputer).
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const epic = s.tasks.createEpic({ projectId: project.id, title: "Checkout" }, [], "user");
  s.tasks.setDelivery(epic.id, "integration", BRANCH, "user");
  const task = ownersTask(s, {
    projectId: project.id,
    title: "Add the thing",
    plan,
    epicId: epic.id,
    links: [{ value: "https://github.com/acme/app/pull/7" }],
  });
  s.tasks.update(task.id, { autoReview: false }, "user");
  /** Hands the task to a connected machine: a local review runs there, Cortex keeping no folder of its own. */
  const onMachine = () => {
    const machine = s.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d-1" }],
    });
    createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
  };
  const linkId = () => s.tasks.summary(task.id).links.find((l) => l.kind === "pr")!.id;
  const setPr = (over: Partial<PrSnapshot> = {}) => s.links.setSnapshot(linkId(), snapshot(over));
  const toReview = () => s.tasks.move(task.id, { status: "review" }, "agent");
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  const turnOn = (automation = SAIL_MERGE_EPIC_PRS) =>
    s.sail.setScope("project", project.id, automation, { mode: "on" });
  const runs = (taskId = task.id) => s.sail.runsForTask(taskId).filter((r) => r.automation === SAIL_MERGE_EPIC_PRS);
  const reviewed = (over: Partial<PrReviewRunOutput> = {}) => {
    const output: PrReviewRunOutput = {
      kind: "pr_review",
      linkId: linkId(),
      prUrl: "https://github.com/acme/app/pull/7",
      headOid: SHA_A,
      round: 1,
      maxRounds: 3,
      reviewUrl: "https://github.com/acme/app/pull/7#pullrequestreview-900",
      reviewId: 900,
      counts: { blocking: 0, major: 0, minor: 1, nit: 0 },
      fyi: 0,
      threshold: "major",
      actionable: 0,
      handoff: "clean",
      ...over,
    };
    const run = s.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: {
        dedupeKey: `${prReviewDedupeKey(output.linkId, output.headOid)}:${output.round}`,
        summary: "review",
        taskId: task.id,
      },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    s.sail.finish(run.id, { output: { ...output } });
  };
  return {
    ...h,
    s,
    engine,
    project,
    epic,
    task,
    onMachine,
    linkId,
    setPr,
    toReview,
    pass,
    turnOn,
    runs,
    reviewed,
    merges,
    opened,
    bodies,
    failMerge: (e: Error | null, refreshed: (() => void) | null = null) => {
      mergeError = e;
      onFail = refreshed;
    },
    failOpen: (e: Error | null) => (openError = e),
  };
}

describe("merge into epic branch", () => {
  it("merges a reviewed, green PR into the epic's branch with a merge commit, once per head, and the task goes Done", async () => {
    const { s, task, setPr, toReview, pass, turnOn, runs, merges, linkId } = setup();
    turnOn();
    toReview();
    setPr();
    await pass();
    expect(merges).toEqual([{ linkId: linkId(), input: { base: BRANCH, headOid: SHA_A } }]);
    expect(runs()[0]).toMatchObject({ status: "succeeded", dedupeKey: `merge:${linkId()}:${SHA_A}` });
    expect(s.tasks.summary(task.id).status).toBe("done");
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("merges into the epic's branch whatever the task says about checking with the user", async () => {
    for (const choice of ["with_epic", "never", "before_merge", "mockup_first"] as const) {
      const { s, task, setPr, toReview, pass, turnOn, merges } = setup();
      s.tasks.update(task.id, checkFlags(choice), "user");
      setPr();
      toReview();
      turnOn();
      await pass();
      expect(merges).toHaveLength(1);
    }
  });

  it("waits for Review, an open PR into the branch, passing checks and a clean merge", async () => {
    const { setPr, toReview, pass, turnOn, merges } = setup();
    turnOn();
    setPr();
    await pass();
    expect(merges).toHaveLength(0); // still Planned
    toReview();
    for (const over of [
      { state: "draft" as const },
      { baseRef: "main" },
      { checks: "pending" as const },
      { checks: "failing" as const },
      { mergeable: "conflicting" as const },
      { mergeable: "unknown" as const },
      // A required check that hasn't reported yet isn't in the rollup: GitHub's merge box is the backstop.
      { mergeState: "blocked" as const },
    ]) {
      setPr(over);
      await pass();
      expect(merges).toHaveLength(0);
    }
    setPr({ reviewDecision: "changes_requested" });
    await pass();
    expect(merges).toHaveLength(0);
    // No checks reported yet: GitHub says none for a moment after a push, so it waits that out.
    vi.useFakeTimers({ toFake: ["Date"] });
    setPr({ checks: "none" });
    await pass();
    expect(merges).toHaveLength(0);
    vi.setSystemTime(Date.now() + NO_CHECKS_WAIT_MS);
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("merges a PR without checks as its 10 minutes end, not at the next tick", async () => {
    vi.useFakeTimers();
    const { engine, setPr, toReview, turnOn, merges } = setup();
    turnOn();
    toReview();
    setPr({ checks: "none" });
    engine.start();
    await vi.advanceTimersByTimeAsync(NO_CHECKS_WAIT_MS - 10);
    expect(merges).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(merges).toHaveLength(1);
  });

  it("waits 1 minute in a repository with no CI, then for a read made after it, and stops if a check appears", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { setPr, toReview, pass, turnOn, merges } = setup();
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    turnOn();
    toReview();
    const noCi = { checks: "none", noCi: true } as const;
    setPr(noCi);
    later(NO_CI_WAIT_MS - 1);
    setPr(noCi);
    await pass();
    expect(merges).toHaveLength(0);
    // The minute is up, but the last read was made before it was.
    later(1000);
    await pass();
    expect(merges).toHaveLength(0);
    // A check that appeared holds it, and so does a required one GitHub hasn't heard from.
    setPr({ checks: "pending" });
    await pass();
    setPr({ ...noCi, mergeState: "blocked" });
    await pass();
    // A lookup that failed brings the long wait back.
    setPr({ checks: "none" });
    await pass();
    expect(merges).toHaveLength(0);
    setPr(noCi);
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("waits again on a new head, however old the link is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { setPr, toReview, pass, turnOn, merges } = setup();
    turnOn();
    setPr({ checks: "pending" });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    toReview();
    setPr({ checks: "none", noCi: true, headOid: SHA_B });
    await pass();
    expect(merges).toHaveLength(0);
    vi.setSystemTime(Date.now() + NO_CI_WAIT_MS);
    setPr({ checks: "none", noCi: true, headOid: SHA_B });
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("waits for the local review loop and for its blocking or major findings", async () => {
    const { onMachine, s, task, setPr, toReview, pass, turnOn, merges } = setup();
    onMachine();
    turnOn();
    s.tasks.update(task.id, { autoReview: true }, "user");
    toReview();
    setPr();
    await pass();
    expect(merges).toHaveLength(0); // round 1 pending
    const round = s.reviews.list(task.id).at(-1)!;
    s.reviews.submit(task.id, { round: round.round, findings: [{ severity: "major", title: "Wrong" }] }, "reviewer");
    await pass();
    expect(merges).toHaveLength(0);
  });

  it("with Review PRs on, merges only once its review of the current head is clean", async () => {
    const { setPr, toReview, pass, turnOn, merges, reviewed } = setup();
    turnOn();
    turnOn(SAIL_REVIEW_PRS);
    toReview();
    setPr();
    await pass();
    expect(merges).toHaveLength(0); // not reviewed yet (Review PRs itself has no runner here)
    reviewed({ headOid: SHA_B, round: 1 }); // an older head says nothing
    reviewed({ actionable: 2, counts: { blocking: 0, major: 2, minor: 0, nit: 0 }, handoff: "fix", round: 2 });
    await pass();
    expect(merges).toHaveLength(0);
    reviewed({ round: 3 });
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("doesn't wait for a review where Your PRs is off, since none will come", async () => {
    const { s, project, setPr, toReview, pass, turnOn, merges } = setup();
    turnOn();
    s.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "on", config: { ownPrs: false } });
    toReview();
    setPr();
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("waits for the user's sign-off where a reviewer asked for it, and merges once they give it", async () => {
    const { s, task, setPr, toReview, pass, turnOn, merges, reviewed } = setup();
    turnOn();
    turnOn(SAIL_REVIEW_PRS);
    setPr();
    toReview();
    const ask = "Needs a person: decide the price";
    const counts = { blocking: 1, major: 0, minor: 0, nit: 0 };
    reviewed({ actionable: 1, counts, handoff: "needs_person", needsPerson: [ask], requests: 1 });
    await pass();
    expect(merges).toHaveLength(0);
    const waiting = s.tasks.detail(task.id).awaitsSignOff!;
    expect(waiting.map((w) => w.request)).toEqual([ask]);
    s.tasks.signOff(task.id, waiting, "user");
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("with Review PRs in Preview, still waits for a real review rather than merging unreviewed", async () => {
    const { s, project, setPr, toReview, pass, turnOn, merges, reviewed } = setup();
    turnOn();
    s.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "preview" });
    toReview();
    setPr();
    await pass();
    expect(merges).toHaveLength(0);
    reviewed({ round: 1 });
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("waits, flagging nothing, while GitHub says the PR needs an approving review", async () => {
    const { s, task, setPr, toReview, pass, turnOn, runs, merges } = setup();
    turnOn();
    toReview();
    setPr({ reviewDecision: "review_required", mergeState: "blocked" });
    await pass();
    expect(merges).toHaveLength(0);
    expect(runs()).toEqual([]);
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    setPr({ reviewDecision: "approved" });
    await pass();
    expect(merges).toHaveLength(1);
  });

  it("doesn't flag GitHub refusing a merge for want of an approval, and tries again once the PR changes", async () => {
    const { s, task, setPr, toReview, pass, turnOn, runs, merges, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "At least 1 approving review is required by reviewers with write access."));
    toReview();
    setPr({ updatedAt: "2026-11-01T10:00:00Z" });
    await pass();
    // Read again with nothing changed on GitHub: still waiting, so no second try.
    setPr({ updatedAt: "2026-11-01T10:00:00Z", title: "read again" });
    await pass();
    expect(merges).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { approval: true } });
    expect(runs()[0]!.summary).toContain("still needs an approving review");
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    expect(s.notifications.list().items.some((n) => n.kind === "sail_failed")).toBe(false);
    // A review changes the PR on GitHub: it is tried again, and merges.
    failMerge(null);
    setPr({ updatedAt: "2026-11-01T11:00:00Z" });
    await pass();
    expect(merges).toHaveLength(2);
    expect(s.tasks.summary(task.id).status).toBe("done");
  });

  it("flags an approval refusal that never passes on the last try", async () => {
    const { s, task, setPr, toReview, pass, turnOn, runs, merges, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "At least 1 approving review is required"));
    toReview();
    for (let i = 1; i <= MERGE_ATTEMPTS; i++) {
      setPr({ updatedAt: `2026-11-01T1${i}:00:00Z` });
      await pass();
    }
    expect(merges).toHaveLength(MERGE_ATTEMPTS);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
    expect(s.tasks.summary(task.id).attention.find((a) => a.kind === "sail")?.message).toMatch(
      /^Ready to merge into the epic branch: .*approving review/,
    );
  });

  it("flags the task Ready to merge into the epic branch when GitHub refuses for another reason, and notifies", async () => {
    const { s, task, setPr, toReview, pass, turnOn, runs, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", 'Required status check "build" is expected'));
    toReview();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
    const summary = s.tasks.summary(task.id);
    expect(summary.status).toBe("review");
    expect(summary.attention.find((a) => a.kind === "sail")?.message).toMatch(
      /^Ready to merge into the epic branch: .*Required status check/,
    );
    expect(s.notifications.list().items.some((n) => n.kind === "sail_failed")).toBe(true);
  });

  it("tries a head again after a failure that may pass, then asks the user", async () => {
    // A stopped clock: every run is made in the same millisecond, so the order of runs can't lean on their times.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-17T08:00:00.000Z") });
    const { s, task, setPr, toReview, pass, turnOn, runs, merges, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "Base branch was modified. Review and try the merge again."));
    toReview();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { retry: true } });
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    // Whatever wakes Sail meanwhile, a try waits a minute for what failed the last one to pass.
    for (let i = 0; i < MERGE_ATTEMPTS; i++) await pass();
    vi.setSystemTime(Date.now() + MERGE_RETRY_MS - 1);
    await pass();
    expect(merges).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1);
    await pass();
    await pass();
    expect(merges).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      vi.setSystemTime(Date.now() + MERGE_RETRY_MS);
      await pass();
    }
    expect(merges).toHaveLength(MERGE_ATTEMPTS);
    expect(runs()[0]).toMatchObject({ needsAttention: true });
    expect(runs()[0]!.summary).toMatch(/^Ready to merge into the epic branch/);
    // A new head starts over.
    failMerge(null);
    setPr({ headOid: SHA_B });
    await pass();
    expect(merges.at(-1)!.input.headOid).toBe(SHA_B);
  });

  it("merges as the minute after a failed try ends, not at the next tick", async () => {
    vi.useFakeTimers();
    const { engine, setPr, toReview, turnOn, merges, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "GitHub at github.com returned HTTP 502"));
    toReview();
    setPr();
    engine.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(merges).toHaveLength(1);
    failMerge(null);
    // A pass comes meanwhile, as the tick's does at the latest.
    await vi.advanceTimersByTimeAsync(MERGE_RETRY_MS / 2);
    await engine.pass();
    await vi.advanceTimersByTimeAsync(MERGE_RETRY_MS / 2 - 200);
    expect(merges).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(merges).toHaveLength(2);
  });

  it("asks the user at once about a refusal that only mentions a number in the 500s", async () => {
    const { setPr, toReview, pass, turnOn, runs, merges, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "Repository rule #512 violated: required review missing"));
    toReview();
    setPr();
    await pass();
    expect(merges).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
  });

  it("retries GitHub's own failures", async () => {
    const { setPr, toReview, pass, turnOn, runs, failMerge } = setup();
    turnOn();
    failMerge(new AppError("VALIDATION", "GitHub at github.com returned HTTP 502"));
    toReview();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { retry: true } });
  });

  it("doesn't count a re-check that found a reason to wait as a try", async () => {
    const { s, task, runs, merges, toReview, setPr } = setup();
    toReview();
    setPr();
    const ctx = {
      services: s,
      engine: s.sail.engine(),
      now: new Date(),
      board: null,
      dryRun: false,
      projects: [{ project: s.projects.get(task.projectId), config: {}, dryRun: false }],
    };
    for (let i = 0; i < MERGE_ATTEMPTS + 1; i++) {
      const [candidate] = await mergeEpicPrs.check(ctx);
      expect(candidate?.data).toMatchObject({ attempt: 1 });
      const run = s.sail.record({ automation: SAIL_MERGE_EPIC_PRS, candidate: candidate!, dryRun: false })!;
      s.sail.start(run.id);
      // Checks start failing between the check and the merge.
      setPr({ checks: "failing" });
      const result = await mergeEpicPrs.act(candidate!, {
        services: s,
        runner: NO_RUNNER,
        gitHosts: NO_GIT_HOSTS,
        baseMergeCheck: NO_BASE_MERGE_CHECK,
        engine: s.sail.engine(),
        boardUrl: "http://x",
        config: {},
        run,
        actor: "sail",
        update: () => {},
      });
      s.sail.finish(run.id, result);
      setPr();
    }
    expect(merges).toHaveLength(0);
    expect(runs().some((r) => r.needsAttention)).toBe(false);
  });

  it("never merges a task of an epic delivered to main", async () => {
    const { s, epic, setPr, toReview, pass, turnOn, merges } = setup();
    s.tasks.setDelivery(epic.id, "main", null, "user");
    turnOn();
    toReview();
    setPr({ baseRef: "main" });
    await pass();
    expect(merges).toHaveLength(0);
  });

  it("opens the epic's draft PR after the first merge, links it, and keeps its description current", async () => {
    const { s, epic, setPr, toReview, pass, turnOn, opened, bodies } = setup();
    turnOn();
    toReview();
    setPr();
    await pass(); // merges
    await pass(); // opens the epic PR
    expect(opened).toEqual([
      expect.objectContaining({ host: "github.com", repo: "acme/app", head: BRANCH, title: "Epic #1: Checkout" }),
    ]);
    expect(opened[0]!.body).toContain("- [x] #2 Add the thing");
    const epicPr = () => s.tasks.summary(epic.id).links.find((l) => l.kind === "pr")!;
    expect(epicPr().url).toBe("https://github.com/acme/app/pull/90");
    // Not polled yet: nothing to update.
    await pass();
    expect(bodies).toHaveLength(0);
    s.links.setSnapshot(epicPr().id, snapshot({ state: "draft", headRef: BRANCH, baseRef: "main" }));
    ownersTask(s, { projectId: s.tasks.summary(epic.id).projectId, title: "Next", epicId: epic.id });
    await pass();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.body).toContain("#3 Next");
    await pass();
    expect(bodies).toHaveLength(1); // same body, same key
  });

  it("merges into a branch the epic didn't make, and leaves the words of a pull request it didn't open alone", async () => {
    const { s, epic, setPr, toReview, pass, turnOn, merges, opened, bodies } = setup();
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
    s.links.add(epic.id, { value: "https://github.com/acme/app/pull/90" }, "user");
    const own = s.tasks.summary(epic.id).links[0]!;
    s.links.setSnapshot(own.id, snapshot({ headRef: "develop", baseRef: "main" }));
    turnOn();
    toReview();
    setPr({ baseRef: "develop" });
    await pass();
    await pass();
    expect(merges.map((m) => m.input)).toEqual([{ base: "develop", headOid: SHA_A }]);
    expect(opened).toEqual([]);
    expect(bodies).toEqual([]);
  });

  it("keeps the description of the pull request it opened itself from such a branch", async () => {
    const { s, epic, task, setPr, toReview, pass, turnOn, opened, bodies } = setup();
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
    turnOn();
    toReview();
    setPr({ baseRef: "develop" });
    await pass();
    // As the refreshed read of the merged PR says.
    setPr({ baseRef: "develop", state: "merged" });
    await pass();
    expect(opened.map((o) => o.head)).toEqual(["develop"]);
    const own = s.tasks.summary(epic.id).links.find((l) => l.kind === "pr")!;
    s.links.setSnapshot(own.id, snapshot({ state: "draft", headRef: "develop", baseRef: "main" }));
    ownersTask(s, { projectId: task.projectId, title: "Next", epicId: epic.id });
    await pass();
    expect(bodies).toHaveLength(1);
  });

  it("merges nothing the user hasn't approved, as when an agent put the epic on a branch that existed", async () => {
    const { s, epic, task, setPr, toReview, pass, turnOn, merges } = setup();
    s.tasks.setDelivery(epic.id, "integration", "develop", "agent", { adopted: true });
    expect(s.tasks.summary(task.id).gate).toMatchObject({ approval: null, needed: true });
    turnOn();
    toReview();
    setPr({ baseRef: "develop" });
    await pass();
    expect(merges).toEqual([]);
    asOwner(() => s.approvals.approve(task.id, s.tasks.summary(task.id).gate!.version!));
    await pass();
    expect(merges.map((m) => m.input)).toEqual([{ base: "develop", headOid: SHA_A }]);
  });

  it("waits for a review the refused merge found missing on such a branch, and merges at the same commit once it is there", async () => {
    const { s, epic, task, setPr, toReview, pass, turnOn, merges, runs, failMerge } = setup();
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
    turnOn();
    toReview();
    setPr({ baseRef: "develop" });
    failMerge(new AppError("VALIDATION", "a branch rule such as a required approval isn't met"), () =>
      setPr({ baseRef: "develop", reviewDecision: "review_required", mergeState: "blocked" }),
    );
    await pass();
    await pass();
    expect(merges).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false });
    expect(runs()[0]!.summary).toContain("still needs an approving review");
    expect(s.tasks.summary(task.id).attention).toEqual([]);
    failMerge(null);
    setPr({ baseRef: "develop", reviewDecision: "approved" });
    await pass();
    expect(merges).toHaveLength(2);
    expect(s.tasks.summary(task.id).status).toBe("done");
  });

  it("merges no pull request of another repository than the project's", async () => {
    const { s, task, setPr, toReview, pass, turnOn, merges, linkId } = setup();
    s.links.remove(linkId(), "user");
    s.links.add(task.id, { value: "https://github.com/acme/other/pull/7" }, "user");
    turnOn();
    toReview();
    setPr();
    await pass();
    expect(merges).toEqual([]);
  });

  it("opens the epic's own pull request beside a fork's from a branch of the same name", async () => {
    const { s, epic, setPr, toReview, pass, turnOn, opened } = setup();
    asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
    s.links.add(epic.id, { value: "https://github.com/acme/app/pull/90" }, "user");
    const fork = s.tasks.summary(epic.id).links[0]!;
    const theirs = { headRef: "develop", baseRef: "main", isCrossRepository: true };
    s.links.setSnapshot(fork.id, snapshot({ ...theirs, state: "merged" }));
    turnOn();
    toReview();
    setPr({ baseRef: "develop", state: "merged" });
    await pass();
    expect(opened.map((o) => o.head)).toEqual(["develop"]);
    // Theirs merging says nothing of the epic's work.
    expect(s.tasks.summary(epic.id).status).toBe("review");
  });

  describe("on a branch the epic didn't make, which merges more than once", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString();
    const develop = () => {
      const t = setup();
      asOwner(() =>
        t.s.tasks.setDelivery(t.epic.id, "integration", "develop", "user", { adopted: true, byUser: true }),
      );
      t.turnOn();
      t.toReview();
      const epicPr = (n: number, over: Partial<PrSnapshot>) => {
        const value = `https://github.com/acme/app/pull/${n}`;
        t.s.links.add(t.epic.id, { value }, "user");
        const link = t.s.tasks.summary(t.epic.id).links.find((l) => l.url === value)!;
        t.s.links.setSnapshot(link.id, snapshot({ headRef: "develop", baseRef: "main", ...over }));
      };
      const mergeInto = (minute: number) => t.setPr({ baseRef: "develop", state: "merged", mergedAt: at(minute) });
      return { ...t, epicPr, mergeInto, status: () => t.s.tasks.summary(t.epic.id).status };
    };

    it("opens the next pull request when one merged before the last of the epic's work went in", async () => {
      const { s, task, epic, opened, epicPr, mergeInto, pass, status } = develop();
      epicPr(90, { state: "merged", mergedAt: at(1) });
      mergeInto(5);
      expect(status()).toBe("review");
      await pass();
      expect(opened.map((o) => o.head)).toEqual(["develop"]);
      epicPr(91, { state: "merged", mergedAt: at(6) });
      expect(status()).toBe("done");
      // And again after the release that took it, for work added since.
      const next = ownersTask(s, {
        projectId: task.projectId,
        title: "Next",
        plan,
        epicId: epic.id,
        links: [{ value: "https://github.com/acme/app/pull/8" }],
      });
      s.tasks.update(next.id, { autoReview: false }, "user");
      s.tasks.move(next.id, { status: "review" }, "agent");
      const link = s.tasks.summary(next.id).links[0]!;
      s.links.setSnapshot(link.id, snapshot({ baseRef: "develop", state: "merged", mergedAt: at(9) }));
      expect(s.tasks.summary(next.id).status).toBe("done");
      expect(status()).toBe("review");
      await pass();
      expect(opened.map((o) => o.head)).toEqual(["develop", "develop"]);
    });

    it("counts no pull request of the branch's into another one", async () => {
      const { opened, epicPr, mergeInto, pass, status } = develop();
      mergeInto(1);
      epicPr(90, { baseRef: "release/4", state: "merged", mergedAt: at(5) });
      expect(status()).toBe("review");
      await pass();
      expect(opened.map((o) => o.head)).toEqual(["develop"]);
    });

    it("opens the next one after somebody's was closed without merging", async () => {
      const { opened, epicPr, mergeInto, pass } = develop();
      mergeInto(1);
      epicPr(80, { state: "open" });
      await pass();
      expect(opened).toEqual([]);
      epicPr(80, { state: "closed" });
      await pass();
      expect(opened.map((o) => o.head)).toEqual(["develop"]);
    });

    it("opens none again after its own was closed, until more of the epic's work goes in", async () => {
      const { opened, epicPr, mergeInto, setPr, pass } = develop();
      mergeInto(1);
      await pass();
      expect(opened).toHaveLength(1);
      epicPr(90, { state: "closed" });
      await pass();
      await pass();
      expect(opened).toHaveLength(1);
      setPr({ baseRef: "develop", state: "merged", mergedAt: new Date(Date.now() + 60_000).toISOString() });
      await pass();
      expect(opened).toHaveLength(2);
    });

    it("reads no pull request of another repository with a branch of that name", async () => {
      const { s, task, epic, opened, mergeInto, pass, status } = develop();
      const other = "https://github.com/acme/other/pull";
      const add = (taskId: string, n: number, over: Partial<PrSnapshot>) => {
        s.links.add(taskId, { value: `${other}/${n}` }, "user");
        const link = s.tasks.summary(taskId).links.find((l) => l.url === `${other}/${n}`)!;
        s.links.setSnapshot(link.id, snapshot({ state: "merged", ...over }));
      };
      add(task.id, 3, { baseRef: "develop", mergedAt: at(1) });
      await pass();
      expect(opened).toEqual([]);
      mergeInto(2);
      add(epic.id, 4, { headRef: "develop", baseRef: "main", mergedAt: at(5) });
      expect(status()).toBe("review");
      await pass();
      expect(opened).toMatchObject([{ repo: "acme/app", head: "develop" }]);
    });

    it("isn't finished by any pull request once its project has no repository", () => {
      const { s, epic, project, epicPr, mergeInto, status } = develop();
      mergeInto(1);
      s.projects.update(project.id, { repository: null });
      epicPr(90, { state: "merged", mergedAt: at(5) });
      expect(status()).toBe("review");
      s.tasks.move(epic.id, { status: "done" }, "user");
      expect(status()).toBe("done");
    });

    it("follows its tasks' pull requests as they are read, linked and removed after the tasks are done", () => {
      const { s, task, epicPr, mergeInto, status } = develop();
      mergeInto(1);
      epicPr(90, { state: "merged", mergedAt: at(5) });
      expect(status()).toBe("done");
      const value = "https://github.com/acme/app/pull/8";
      s.links.add(task.id, { value }, "user");
      const late = s.tasks.summary(task.id).links.find((l) => l.url === value)!;
      s.links.setSnapshot(late.id, snapshot({ baseRef: "develop", state: "merged", mergedAt: at(9) }));
      expect(status()).toBe("review");
      s.links.remove(late.id, "user");
      expect(status()).toBe("done");
    });
  });

  it("leaves a task with a target branch of its own to its own switch", async () => {
    const { s, task, setPr, toReview, pass, turnOn, merges } = setup();
    asOwner(() => s.tasks.update(task.id, { targetBranch: BRANCH }, "user"));
    turnOn();
    toReview();
    setPr();
    await pass();
    expect(merges).toEqual([]);
  });
});

describe("epic PR title", () => {
  it("opens the epic's PR with a conventional title when its merged child PRs have one", async () => {
    const { toReview, setPr, pass, turnOn, opened } = setup();
    turnOn();
    toReview();
    setPr({ title: "feat(web): add a checkout page" });
    await pass(); // merges
    await pass(); // opens the epic PR
    expect(opened[0]!.title).toBe("feat(web): checkout");
  });

  it("parses config-conventional headers", () => {
    expect(parseConventionalHeader("fix(server)!: stop leaking")).toEqual({
      type: "fix",
      scope: "server",
      breaking: true,
      subject: "stop leaking",
    });
    expect(parseConventionalHeader("Epic #3: Checkout")).toBeNull();
    expect(parseConventionalHeader("feat:no space")).toBeNull();
    expect(parseConventionalHeader("Add the thing")).toBeNull();
  });

  const epic = (title: string) => ({ number: 7, title });

  it("keeps Epic #N: <title> when no child PR is conventional", () => {
    expect(epicPrTitle(epic("Checkout"), ["Add the thing", ""])).toBe("Epic #7: Checkout");
    expect(epicPrTitle(epic("Checkout"), [])).toBe("Epic #7: Checkout");
  });

  it("picks feat over fix, else the most common type, ties to the first merged", () => {
    expect(epicPrTitle(epic("Sync"), ["fix: a", "feat: b", "fix: c"])).toBe("feat: sync");
    expect(epicPrTitle(epic("Sync"), ["chore: a", "fix: b"])).toBe("fix: sync");
    expect(epicPrTitle(epic("Sync"), ["docs: a", "chore: b", "chore: c"])).toBe("chore: sync");
    expect(epicPrTitle(epic("Sync"), ["docs: a", "chore: b"])).toBe("docs: sync");
  });

  it("adds a scope only when every conventional child shares it, and carries a breaking mark", () => {
    expect(epicPrTitle(epic("Sync"), ["feat(web): a", "fix(web): b", "Plain"])).toBe("feat(web): sync");
    expect(epicPrTitle(epic("Sync"), ["feat(web): a", "fix(server): b"])).toBe("feat: sync");
    expect(epicPrTitle(epic("Sync"), ["feat(web): a", "fix: b"])).toBe("feat: sync");
    expect(epicPrTitle(epic("Sync"), ["feat(web): a", "fix(web)!: b"])).toBe("feat(web)!: sync");
  });

  it("lowercases the first word, since commitlint's subject-case rejects a capital first character", () => {
    const t = ["feat: a"];
    expect(epicPrTitle(epic("Git backups  across\nmachines."), t)).toBe("feat: git backups across machines");
    expect(epicPrTitle(epic("GitHub sync"), t)).toBe("feat: github sync");
    expect(epicPrTitle(epic("API keys"), t)).toBe("feat: api keys");
    expect(epicPrTitle(epic("iOS app"), t)).toBe("feat: iOS app");
    expect(epicPrTitle(epic("Éclair support"), t)).toBe("feat: éclair support");
    expect(epicPrTitle(epic("..."), t)).toBe("Epic #7: ...");
  });

  it("keeps the parts of an epic title that is already a header, and cleans its subject", () => {
    expect(epicPrTitle(epic("fix(server): stop leaking"), ["feat: a"])).toBe("fix(server): stop leaking");
    expect(epicPrTitle(epic("fix(server)!: Stop leaking."), ["feat: a"])).toBe("fix(server)!: stop leaking");
  });

  it("counts only config-conventional's types as conventional", () => {
    expect(parseConventionalHeader("release: v1")).toBeNull();
    expect(epicPrTitle(epic("Sync"), ["release: v1", "wip: x"])).toBe("Epic #7: Sync");
    expect(epicPrTitle(epic("release: v1"), ["feat: a"])).toBe("feat: release: v1");
  });

  it("shortens the header to 100 characters", () => {
    const title = epicPrTitle(epic(`Big ${"word ".repeat(40)}`), ["feat: a"]);
    expect(title.length).toBeLessThanOrEqual(100);
    expect(title.startsWith("feat: big word")).toBe(true);
  });
});

describe("the epic's PR when opening it fails", () => {
  it("tries again after the next merge", async () => {
    const { s, project, epic, setPr, toReview, pass, turnOn, opened, failOpen } = setup();
    turnOn();
    failOpen(new AppError("VALIDATION", "GitHub is unavailable"));
    toReview();
    setPr();
    await pass(); // merges
    await pass(); // tries to open the epic PR, and fails
    expect(opened).toHaveLength(1);
    await pass();
    expect(opened).toHaveLength(1);
    failOpen(null);
    const next = ownersTask(s, {
      projectId: project.id,
      title: "Next",
      plan,
      epicId: epic.id,
      links: [{ value: "https://github.com/acme/app/pull/8" }],
    });
    s.tasks.update(next.id, { autoReview: false }, "user");
    s.tasks.move(next.id, { status: "review" }, "agent");
    const link = s.tasks.summary(next.id).links.find((l) => l.kind === "pr")!;
    s.links.setSnapshot(link.id, snapshot({ headOid: SHA_B }));
    await pass(); // merges the second
    await pass(); // opens the epic PR
    expect(opened).toHaveLength(2);
    expect(s.tasks.summary(epic.id).links.some((l) => l.kind === "pr")).toBe(true);
  });
});

describe("the default-branch guard", () => {
  const epicTarget = { branch: BRANCH as string | null, source: "epic" as const };

  it("refuses the default branch, a branch that isn't the task's epic's, and a retargeted PR", () => {
    const ok = { base: BRANCH, expectedBase: BRANCH, defaultBranch: "main", target: epicTarget };
    expect(() => checkSailMergeTarget(ok)).not.toThrow();
    expect(() => checkSailMergeTarget({ ...ok, base: "main" })).toThrow(MergeTargetError);
    expect(() => checkSailMergeTarget({ ...ok, base: "main", expectedBase: "main" })).toThrow(
      /never merges .* into the default branch/,
    );
    // The epic's branch became the default one.
    expect(() => checkSailMergeTarget({ ...ok, defaultBranch: BRANCH })).toThrow(/never merges .* into the default/);
    expect(() => checkSailMergeTarget({ ...ok, base: "release", expectedBase: "release" })).toThrow(
      /release isn't the branch of the task's epic/,
    );
    // An epic/ branch is no licence by its name: it has to be this task's epic's.
    expect(() => checkSailMergeTarget({ ...ok, base: "epic/2-other", expectedBase: "epic/2-other" })).toThrow(
      /isn't the branch of the task's epic/,
    );
    expect(() => checkSailMergeTarget({ ...ok, target: { branch: BRANCH, source: "task" } })).toThrow(MergeTargetError);
    expect(() => checkSailMergeTarget({ ...ok, base: "epic/2-other" })).toThrow(/now merges into/);
    expect(() => checkSailMergeTarget({ ...ok, baseExists: false })).toThrow(/no longer exists/);
    expect(() => checkSailMergeTarget({ ...ok, defaultBranch: null })).toThrow(/default branch/);
  });

  it("lets a flagged task into its named target, or with none into the default branch, and nowhere else", () => {
    const into = "target" as const;
    const none = { branch: null, source: "repository" as const };
    const main = { base: "main", expectedBase: "main", defaultBranch: "main", target: none, into };
    expect(() => checkSailMergeTarget(main)).not.toThrow();
    for (const base of [BRANCH, "release"]) {
      expect(() => checkSailMergeTarget({ ...main, base, expectedBase: base })).toThrow(/not the default branch/);
    }
    expect(() => checkSailMergeTarget({ ...main, base: "release" })).toThrow(/now merges into release/);
    expect(() => checkSailMergeTarget({ ...main, defaultBranch: null })).toThrow(/default branch/);
    // Without `into`, the default branch stays out of reach.
    expect(() => checkSailMergeTarget({ ...main, into: undefined })).toThrow(/never merges .* into the default/);

    for (const source of ["task", "project"] as const) {
      const named = { ...main, base: "release", expectedBase: "release", target: { branch: "release", source } };
      expect(() => checkSailMergeTarget(named)).not.toThrow();
      expect(() => checkSailMergeTarget({ ...named, base: "main", expectedBase: "main" })).toThrow(/goes into release/);
      expect(() => checkSailMergeTarget({ ...named, base: "main" })).toThrow(/now merges into main/);
      expect(() => checkSailMergeTarget({ ...named, baseExists: false })).toThrow(/no longer exists/);
      expect(() => checkSailMergeTarget({ ...named, defaultBranch: null })).toThrow(/default branch/);
    }
    expect(() => checkSailMergeTarget({ ...main, target: epicTarget })).toThrow(/its epic's branch/);
  });

  it("fails the run, flagged, when GitHub's guard refuses", async () => {
    const { setPr, toReview, pass, turnOn, runs, failMerge } = setup();
    turnOn();
    failMerge(new MergeTargetError("Sail never merges into the default branch (main)"));
    toReview();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "failed", needsAttention: true });
    expect(runs()[0]!.error).toMatch(/never merges into the default branch/);
  });
});

describe("a PR merged from elsewhere", () => {
  it("ends the run as done, not failed or tried again, when the PR was merged meanwhile", async () => {
    const { setPr, toReview, pass, turnOn, runs, failMerge } = setup();
    turnOn();
    failMerge(new AlreadyMergedError(7));
    toReview();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "succeeded", summary: "PR #7 was merged already" });
    expect(runs()[0]!.needsAttention).toBe(false);
  });
});

describe("epicPrBody", () => {
  it("lists each task with its state, PRs and reviews, and holds no times", () => {
    const { s, epic, task, setPr } = setup();
    setPr({ state: "merged" });
    const body = epicPrBody(s.tasks.summary(epic.id), [s.tasks.summary(task.id)], () => []);
    expect(body).toContain(`delivered through the integration branch \`${BRANCH}\``);
    expect(body).toContain("It never merges this pull request");
    expect(body).toContain("## Tasks (0 of 1 done)");
    expect(body).toMatch(
      /- \[ \] #2 Add the thing · Planned · \[PR #7\]\(https:\/\/github.com\/acme\/app\/pull\/7\) merged/,
    );
  });
});
