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
import { checkSailMergeTarget, MergeTargetError } from "../../integrations/git/prMerge.ts";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../../integrations/git/gitHosts.ts";
import { NO_RUNNER } from "../types.ts";

import { mergeEpicPrs } from "./mergeEpicPrs.ts";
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

  it("still waits for a real review with Review PRs in Preview, and for none where Your PRs is off", async () => {
    const previewed = setup();
    previewed.turnOn();
    previewed.s.sail.setScope("project", previewed.project.id, SAIL_REVIEW_PRS, { mode: "preview" });
    previewed.toReview();
    previewed.setPr();
    await previewed.pass();
    expect(previewed.merges).toHaveLength(0);
    previewed.reviewed({ round: 1 });
    await previewed.pass();
    expect(previewed.merges).toHaveLength(1);

    const notReviewed = setup();
    notReviewed.turnOn();
    notReviewed.s.sail.setScope("project", notReviewed.project.id, SAIL_REVIEW_PRS, {
      mode: "on",
      config: { ownPrs: false },
    });
    notReviewed.toReview();
    notReviewed.setPr();
    await notReviewed.pass();
    expect(notReviewed.merges).toHaveLength(1);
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

    it("counts no pull request of the branch's into another one", async () => {
      const { opened, epicPr, mergeInto, pass, status } = develop();
      mergeInto(1);
      epicPr(90, { baseRef: "release/4", state: "merged", mergedAt: at(5) });
      expect(status()).toBe("review");
      await pass();
      expect(opened.map((o) => o.head)).toEqual(["develop"]);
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
});
