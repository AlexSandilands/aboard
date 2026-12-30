import {
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  BRAND,
  AGENT_WAIT_CEILING_MS,
  NO_CHECKS_WAIT_MS,
  PR_SETTLE_MS,
  currentPrReview,
  isUnapproved,
  isRetried,
  legacyPrReviewMarker,
  prReviewDedupeKey,
  prReviewHeader,
  prReviewMarker,
  prReviewOutput,
  type SailEngineSettings,
  type PrReviewIssue,
  type BaseMergeCheckResult,
  type PrSnapshot,
  type ReviewerAtHead,
  type VerifyRun,
  verifyFilePath,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../../errors.ts";
import {
  StaleBaseError,
  StaleReviewError,
  type PostReviewInput,
  type PrBase,
  type ReviewThreadDetail,
} from "../../integrations/git/gitHost.ts";
import { GithubApiError } from "../../integrations/git/githubApi.ts";
import { githubAgentHints } from "../../integrations/git/githubHost.ts";
import { createRepos } from "../../db/repos/index.ts";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../../integrations/git/gitHosts.ts";
import {
  WorktreeHeadError,
  type BaseMergeCheck,
  type Runner,
  type RunnerRequest,
  type RunnerResult,
} from "../types.ts";
import { RUN_SERVER_NAME } from "../../mcp/runTokens.ts";
import { notMergeable, isPrLink, type PrLink } from "../mergeGate.ts";
import { taskPrReviewsAtHead } from "../prReviewers.ts";
import {
  REVIEW_ATTEMPTS,
  reviewThreadMessage,
  earlierReviews,
  renderReview,
  reviewHandoff,
  reviewPrompt,
  type EarlierReview,
  reviewPrs,
} from "./reviewPrs.ts";
import { fixPrs } from "./fixPrs.ts";
import { NOT_STARTED_RETRY_MS } from "../reviewRetry.ts";
import { asOwner } from "../../test/signIn.ts";
import { ownersTask } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";
const SHA_C = "c3d4e5f60718293a4b5c6d7e8f9012345678a1b2";
const SHA_D = "d4e5f60718293a4b5c6d7e8f9012345678a1b2c3";

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "open",
  title: "Add the thing",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headRef: "feat/thing",
  updatedAt: null,
  headOid: SHA_A,
  ...over,
});

const issue = (severity: PrReviewIssue["severity"], over: Partial<PrReviewIssue> = {}): PrReviewIssue => ({
  severity,
  title: `A ${severity}`,
  file: "src/a.ts",
  line: 3,
  body: "It goes wrong when empty.",
  fyi: false,
  ...over,
});

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

interface Post {
  host: string;
  repo: string;
  number: number;
  input: PostReviewInput;
}

function setup(opts: { baseMergeCheck?: BaseMergeCheck } = {}) {
  const requests: RunnerRequest[] = [];
  const posts: Post[] = [];
  let issues: PrReviewIssue[] = [];
  let answer: ((request: RunnerRequest) => unknown) | null = null;
  let hold: Promise<void> | null = null;
  let usedModel: string | null = null;
  let postError: string | Error | null = null;
  const reread: string[] = [];
  let runnerError: Error | null = null;
  /** The PR's head on GitHub right now: what the snapshot says, as in the real integration. */
  let live: () => string = () => SHA_A;
  let liveOverride: string | null = null;
  /** The PR's base on GitHub right now; what the snapshot says unless a test sets it. */
  let base: PrBase | null = null;
  let baseError: Error | null = null;
  let snapshotNow: () => PrSnapshot | null = () => null;
  // The engine's clock runs ahead of the board's, past the settle window after a head move, unless a test sets it.
  let clockOffset = 3 * 60_000;
  /** The task's T3 thread, once a test links one; a nudge reaches it, as the real runner's does. */
  let threadUrl: string | null = null;
  let nudgeError: Error | null = null;
  let onNudge: ((request: RunnerRequest) => void) | null = null;
  const runner: Runner = {
    start: async (request, update = () => {}): Promise<RunnerResult> => {
      requests.push(request);
      if (request.kind === "nudge") {
        if (nudgeError) throw nudgeError;
        onNudge?.(request);
        return { runner: "t3", threadUrl: threadUrl ?? undefined, result: null };
      }
      // A reviewer on a typed model records it, as the real runner does once it has resolved one.
      const choice = request.options.modelChoice as { provider?: string; model?: string } | undefined;
      update({
        runner: "headless",
        costUsd: 0.5,
        ...(choice?.provider
          ? { model: { provider: choice.provider, model: choice.model ?? null, effort: null, source: "automation" } }
          : {}),
      });
      if (runnerError) throw runnerError;
      if (hold) await hold;
      const output = answer ? answer(request) : { summary: "Looks reasonable.", issues };
      return { runner: "headless", result: null, output, ...(usedModel ? { usedModel } : {}) };
    },
  };
  const resolved: string[] = [];
  let threads: ReviewThreadDetail[] = [];
  const gitHosts: GitHostActions = {
    ...NO_GIT_HOSTS,
    ownAccounts: async () => ["me"],
    // What Fix PRs tells its agent, for the tests that run it too.
    agentHints: githubAgentHints,
    reviewThreads: async () => ({ headOid: live(), commits: [], threads }),
    resolveReviewThread: async (_host, id) => {
      resolved.push(id);
    },
    postReview: async (ref, input) => {
      posts.push({ ...ref, input });
      if (postError) throw typeof postError === "string" ? new Error(postError) : postError;
      // As the real one: refuse when the PR's head isn't the commit that was reviewed.
      const headOid = live();
      if (!headOid.startsWith(input.reviewedSha)) throw new StaleReviewError(headOid, input.reviewedSha);
      const id = 100 + posts.length;
      return { id, url: `https://github.com/acme/app/pull/7#pullrequestreview-${id}`, headOid, folded: 0 };
    },
    prHead: async () => live(),
    prBase: async () => {
      if (baseError) throw baseError;
      return base ?? { ref: snapshotNow()?.baseRef ?? null, changedAt: null };
    },
    rereadPr: async (link) => {
      reread.push(link.id);
    },
  };
  const h = createTestHarness({ integrations: { automations: [reviewPrs, fixPrs] } });
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner,
    gitHosts,
    ...(opts.baseMergeCheck ? { baseMergeCheck: opts.baseMergeCheck } : {}),
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
    now: () => new Date(Date.now() + clockOffset),
  });
  engines.push(engine);
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const task = ownersTask(s, {
    projectId: project.id,
    title: "Add the thing",
    plan,
    links: [{ value: "https://github.com/acme/app/pull/7" }],
  });
  // Started: Sail leaves a Backlog or Planned task's PRs alone.
  s.tasks.move(task.id, { status: "in_progress" }, "agent");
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
  snapshotNow = () => {
    const link = s.tasks.summary(task.id).links.find((l) => l.kind === "pr");
    return link?.kind === "pr" ? link.snapshot : null;
  };
  live = () => liveOverride ?? snapshotNow()?.headOid ?? SHA_A;
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  const turnOn = (config?: Record<string, unknown>) =>
    s.sail.setScope("project", project.id, SAIL_REVIEW_PRS, {
      mode: "on",
      ...(config ? { config } : {}),
    });
  const runs = () => s.sail.runsForTask(task.id).filter((r) => r.automation === SAIL_REVIEW_PRS);
  const threadLink = () => s.tasks.summary(task.id).links.find((l) => l.kind === "t3_thread")!;
  /** What T3's live poll reports for the task's thread now: settled once its agent has finished its turn. */
  const threadIs = (settled: boolean) => s.links.setSnapshot(threadLink().id, { title: "T", status: "idle", settled });
  /** Links the task's implementing T3 thread. */
  const withThread = (settled = false) => {
    s.links.add(task.id, { value: "t3code://threads/env/thread-1" }, "agent");
    threadUrl = threadLink().url;
    threadIs(settled);
  };
  const notes = () =>
    s.tasks
      .detail(task.id)
      .events.filter((e) => e.type === "note")
      .map((e) => (e.payload as { text: string }).text);
  return {
    ...h,
    s,
    engine,
    project,
    task,
    onMachine,
    requests,
    posts,
    reread,
    linkId,
    setIssues: (next: PrReviewIssue[]) => (issues = next),
    answerWith: (fn: (request: RunnerRequest) => unknown) => (answer = fn),
    holdRunner: (promise: Promise<void> | null) => {
      hold = promise;
    },
    setUsedModel: (model: string | null) => (usedModel = model),
    failPost: (message: string | Error | null) => (postError = message),
    failRunner: (error: Error | null) => (runnerError = error),
    failBase: (error: Error | null) => (baseError = error),
    setLive: (sha: string | null) => {
      liveOverride = sha;
    },
    setBase: (next: PrBase | null) => (base = next),
    setPr,
    pass,
    turnOn,
    /** How far ahead of the board's clock the engine's runs. */
    setClockOffset: (ms: number) => (clockOffset = ms),
    engineSettings: (patch: Partial<SailEngineSettings>) => s.sail.updateEngine(patch),
    /** Review PRs' board-scope config (rounds) and Fix PRs' (the fix threshold the review applies). */
    prSettings: ({ rounds, fixThreshold }: { rounds?: number; fixThreshold?: string }) => {
      if (rounds !== undefined) s.sail.setScope("board", null, SAIL_REVIEW_PRS, { config: { rounds } });
      if (fixThreshold !== undefined) {
        s.sail.setScope("board", null, SAIL_FIX_PRS, { config: { fixThreshold } });
      }
    },
    runs,
    notes,
    resolved,
    setThreads: (next: ReviewThreadDetail[]) => (threads = next),
    withThread,
    threadIs,
    failNudge: (error: Error | null) => (nudgeError = error),
    /** Something that happens when a nudge reaches the task's thread (its agent waking up, say). */
    whenNudged: (fn: ((request: RunnerRequest) => void) | null) => (onNudge = fn),
  };
}

describe("review PRs: triggers", () => {
  it("reviews an open PR once the poller has seen it, and not before", async () => {
    const { requests, setPr, pass, turnOn, runs } = setup();
    turnOn();
    await pass();
    // The link has no snapshot yet: nothing to review.
    expect(requests).toHaveLength(0);
    setPr();
    await pass();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.label).toBe("Review PRs · PR #7 round 1");
    expect(runs()).toHaveLength(1);
  });

  it("leaves task PRs alone where Your PRs is off, and picks them up again when it is back on", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn({ ownPrs: false });
    setPr();
    await pass();
    expect(requests).toHaveLength(0);
    turnOn({ ownPrs: true });
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("reviews a task whose epic has its own On even where Your PRs is off", async () => {
    const { requests, setPr, pass, turnOn, s, project, task } = setup();
    turnOn({ ownPrs: false });
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Checkout" }, [task.id], "user");
    setPr();
    await pass();
    expect(requests).toHaveLength(0);
    s.sail.setScope("epic", epic.id, SAIL_REVIEW_PRS, { mode: "on" }, project.id);
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("skips merged and closed PRs, and drafts unless asked", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn();
    for (const state of ["merged", "closed", "draft"] as const) {
      setPr({ state });
      await pass();
    }
    expect(requests).toHaveLength(0);
    turnOn({ reviewDrafts: true });
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("skips PRs from forks, and PRs with no branch or commit yet", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn();
    setPr({ isCrossRepository: true });
    await pass();
    setPr({ headOid: null });
    await pass();
    setPr({ headRef: null });
    await pass();
    expect(requests).toHaveLength(0);
  });

  it("skips tasks that are Done", async () => {
    const { s, task, setPr, pass, turnOn, requests } = setup();
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "done" }, "agent");
    await pass();
    expect(requests).toHaveLength(0);
  });

  it("leaves the PR of a task that waits for approval alone, until it has it", async () => {
    const { requests, setPr, pass, turnOn, s, task } = setup();
    // Rewritten by somebody else before any agent began on it: the owner's yes no longer covers it.
    s.tasks.update(task.id, { description: "Something else" }, "agent");
    expect(isUnapproved(s.tasks.summary(task.id))).toBe(true);
    turnOn();
    setPr();
    await pass();
    expect(requests).toHaveLength(0);
    asOwner(() => s.approvals.approve(task.id, s.tasks.summary(task.id).gate!.version!));
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("leaves a Backlog or Planned task's PR alone until the task starts, with auto-review off", async () => {
    const { s, task, setPr, pass, turnOn, requests } = setup();
    turnOn();
    expect(s.reviews.effectiveAutoReview(task.id)).toBe(false);
    setPr();
    for (const status of ["backlog", "planned"] as const) {
      s.tasks.move(task.id, { status }, "user");
      await pass();
      expect(requests).toHaveLength(0);
    }
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("waits for the task's local review to finish, then reviews the head", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true });
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    // Round 1 is pending, then raised a major: the fixes are still to be reviewed.
    await pass();
    expect(requests).toHaveLength(0);
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    await pass();
    expect(requests).toHaveLength(0);
    // Resolving it makes the board open round 2: still waiting.
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    expect(s.tasks.summary(task.id).review?.state).toBe("pending");
    await pass();
    expect(requests).toHaveLength(0);
    // A stalled round (no one could run it) holds the PR back too.
    s.reviews.setRoundStatus(s.reviews.list(task.id).at(-1)!.id, "stalled", { actor: "board reviewer" });
    await pass();
    expect(requests).toHaveLength(0);
    // The loop ends clean: the current head is reviewed.
    s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" });
    s.reviews.submit(task.id, { findings: [] }, "reviewer");
    await pass();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain(`head commit ${SHA_A}`);
  });

  it("reviews the PR once the local loop ends at the round limit, stuck or not", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true, reviewMaxRounds: 1 });
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.submit(task.id, { findings: [{ severity: "blocking", title: "x" }] }, "reviewer");
    expect(s.tasks.summary(task.id).review?.state).toBe("stuck");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("counts a clean PR review as the re-review of fixes made in the last local round", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true, reviewMaxRounds: 1 });
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    expect(s.tasks.summary(task.id).review).toMatchObject({ state: "fixed", round: 1, verifiedOnPr: false });
    // Timestamps have millisecond resolution: the review has to finish after the fix.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pass();
    expect(requests).toHaveLength(1);
    expect(s.tasks.summary(task.id).review).toMatchObject({ state: "clean", verifiedOnPr: true });
  });

  it("doesn't count a PR review that asked for fixes as the re-review", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, setIssues, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true, reviewMaxRounds: 1 });
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    setIssues([issue("major")]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pass();
    expect(requests).toHaveLength(1);
    expect(s.tasks.summary(task.id).review).toMatchObject({ state: "fixed", verifiedOnPr: false });
  });

  it("doesn't hold a PR for fixes nobody will re-review because auto-review is off for the task", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    // A one-off round on request: the major is fixed, and the board won't open round 2 with auto-review off.
    s.reviews.openRound(task.id, { trigger: "manual", actor: "user" });
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    expect(s.tasks.summary(task.id).review?.state).toBe("fixed");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("reviews a PR on an in-progress task when auto-review is off for it", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.tasks.update(task.id, { autoReview: false }, "agent");
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("waits for the next loop when a task goes back to In Progress after its loop", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true });
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    expect(s.tasks.summary(task.id).review?.state).toBe("pending");
    await pass();
    expect(requests).toHaveLength(0);
  });

  it("reviews each head commit once, and a new one again as the next round", async () => {
    const { requests, setPr, pass, turnOn, runs } = setup();
    turnOn();
    setPr();
    await pass();
    await pass();
    expect(requests).toHaveLength(1);
    setPr({ headOid: SHA_B });
    await pass();
    await pass();
    expect(requests).toHaveLength(2);
    expect(runs()).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 2 of 3");
    expect(requests[1]!.label).toBe("Review PRs · PR #7 round 2");
  });

  it("reviews the same head again, whole, once the PR goes into another branch", async () => {
    const { s, task, requests, setPr, pass, turnOn, runs, linkId } = setup();
    turnOn();
    setPr({ baseRef: "main" });
    await pass();
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ headOid: SHA_A, baseRef: "main", handoff: "clean" });
    const reviews = () => {
      const link = s.tasks.summary(task.id).links.find((l) => l.id === linkId());
      return taskPrReviewsAtHead(s, s.tasks.summary(task.id), runs(), link as PrLink);
    };
    expect(reviews().combined?.handoff).toBe("clean");

    setPr({ baseRef: "develop" });
    // The verdict was of another diff: nothing counts until the head is read again.
    expect(reviews().combined).toBeNull();
    await pass();
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 2 of 3");
    expect(requests[1]!.prompt).toContain("the PR went into `main` then and goes into `develop` now");
    expect(requests[1]!.prompt).toContain("read the whole diff again this round");
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ headOid: SHA_A, baseRef: "develop" });
    expect(reviews().combined?.handoff).toBe("clean");
  });

  it("doesn't count a review that doesn't say what it was read against, on a task with a target branch", async () => {
    const { s, task, requests, setPr, pass, turnOn, runs } = setup();
    turnOn();
    // As a review from before the base was kept.
    setPr();
    const link = () => s.tasks.summary(task.id).links.find((l) => l.kind === "pr") as PrLink;
    const old = { ...link(), snapshot: { ...link().snapshot!, baseRef: "develop" } };
    await pass();
    expect(requests).toHaveLength(1);
    const run = runs()[0]!;
    const bare = { ...run, output: { ...run.output } };
    delete bare.output.baseRef;
    expect(taskPrReviewsAtHead(s, s.tasks.summary(task.id), [bare], old).combined?.handoff).toBe("clean");
    const targeted = { ...s.tasks.summary(task.id), targetBranch: "develop" };
    expect(taskPrReviewsAtHead(s, targeted, [bare], old).combined).toBeNull();
  });

  it("counts nothing for a review whose base was changed while it ran, and reviews against the new one", async () => {
    const { requests, posts, reread, setPr, pass, turnOn, failPost, runs, linkId } = setup();
    turnOn();
    setPr({ baseRef: "main" });
    failPost(new StaleBaseError("develop", "main"));
    await pass();
    expect(posts[0]!.input.base).toEqual({ ref: "main", changedAt: null });
    // Released: no round used, nothing failed, and the PR is read again before the next pass.
    expect(runs()[0]).toMatchObject({
      status: "skipped",
      needsAttention: false,
      summary: "PR #7's base branch was changed while it was being reviewed",
    });
    expect(prReviewOutput(runs()[0]!)).toBeNull();
    expect(reread).toEqual([linkId()]);
    failPost(null);
    setPr({ baseRef: "develop" });
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ headOid: SHA_A, baseRef: "develop" });
  });

  it("compares with the base as it was when the reviewer began, however shortly before that it was changed", async () => {
    const { requests, posts, setPr, setBase, pass, turnOn, runs } = setup();
    turnOn();
    const changedAt = new Date().toISOString();
    setPr({ baseRef: "develop" });
    // GitHub already has another base than the board read: nobody reads the wrong diff.
    setBase({ ref: "main", changedAt });
    await pass();
    expect(requests).toHaveLength(0);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false });
    setBase({ ref: "develop", changedAt });
    await pass();
    expect(requests).toHaveLength(1);
    expect(posts.map((p) => p.input.base)).toEqual([{ ref: "develop", changedAt }]);
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ baseRef: "develop", round: 1 });
  });

  it("waits for a review that is still running, and skips it (no failure, no round) if the head moved meanwhile", async () => {
    const { requests, posts, setPr, pass, turnOn, holdRunner, runs, engine } = setup();
    turnOn();
    let release!: () => void;
    holdRunner(new Promise<void>((resolve) => (release = resolve)));
    setPr();
    await engine.pass();
    expect(requests).toHaveLength(1);
    // A push while round 1 is going: no second review beside it.
    setPr({ headOid: SHA_B });
    await engine.pass();
    expect(requests).toHaveLength(1);
    holdRunner(null);
    release();
    await engine.idle();
    // Round 1 read the old head: GitHub's is the new one, so nothing was posted and nothing failed.
    expect(posts).toHaveLength(1);
    expect(runs().find((r) => r.dedupeKey.endsWith(SHA_A))).toMatchObject({
      status: "skipped",
      summary: "PR #7 moved on while it was being reviewed",
      needsAttention: false,
    });
    // The latest head is reviewed next, and it is still the first round.
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
    expect(requests[1]!.prompt).toContain(`head commit ${SHA_B}`);
    expect(runs().filter((r) => r.status === "succeeded")).toHaveLength(1);
  });

  it("skips, without a failure or a round, when the branch moved past the commit before the agent started", async () => {
    const { setPr, pass, turnOn, failRunner, runs, posts, requests } = setup();
    turnOn();
    failRunner(new WorktreeHeadError("The branch moved on", SHA_B, true));
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false });
    expect(posts).toEqual([]);
    failRunner(null);
    setPr({ headOid: SHA_B });
    await pass();
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
  });

  it("fails the run, flagged, when the worktree is at a commit that was never the PR's", async () => {
    const { setPr, pass, turnOn, failRunner, runs, posts } = setup();
    turnOn();
    // GitHub still says a1b2c3d is the head, so it is the checkout that's wrong.
    failRunner(new WorktreeHeadError("The worktree is at 9999999, not the PR's head a1b2c3d", "9999999", false));
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "failed", needsAttention: true });
    expect(runs()[0]!.error).toContain("not the PR's head");
    expect(posts).toEqual([]);
  });

  it("skips, not fails, when the branch was rewritten: the worktree isn't past the commit, but GitHub's head isn't it either", async () => {
    const { setPr, pass, turnOn, failRunner, setLive, runs, requests } = setup();
    turnOn();
    failRunner(new WorktreeHeadError("The worktree is at ffffff0, not the PR's head a1b2c3d", "ffffff0", false));
    // The poll hasn't caught up yet, but GitHub already has the force-pushed head.
    setLive(SHA_C);
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({
      status: "skipped",
      summary: "PR #7 moved on while it was being reviewed",
      needsAttention: false,
    });
    // And it is no round used: the new head is the first.
    failRunner(null);
    setLive(null);
    setPr({ headOid: SHA_C });
    await pass();
    expect(requests.at(-1)!.prompt).toContain("review round 1 of 3");
  });

  it("says so under Needs attention when the PR changes after its last round, instead of skipping it silently", async () => {
    const { s, task, requests, setPr, pass, turnOn, prSettings, runs } = setup();
    prSettings({ rounds: 2 });
    turnOn();
    for (const sha of [SHA_A, SHA_B, SHA_C]) {
      setPr({ headOid: sha, baseRef: "main" });
      await pass();
    }
    expect(requests).toHaveLength(2);
    const stopped = runs()[0]!;
    expect(stopped).toMatchObject({ status: "skipped", needsAttention: true });
    expect(stopped.summary).toContain("PR #7 changed after Review PRs' last round (round 2, at b2c3d4e)");
    expect(stopped.summary).toContain("retry this run to allow one more round");
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({
        kind: "sail",
        message: expect.stringContaining("changed after Review PRs' last round"),
      }),
    );
    // Nothing more at that head until the user says so.
    await pass();
    expect(runs()).toHaveLength(3);
  });

  it("counts a failed review as a round used", async () => {
    const { setPr, pass, turnOn, requests, failPost, prSettings, runs } = setup();
    prSettings({ rounds: 2 });
    turnOn();
    // Round 1 fails after the agent ran: it used its round.
    failPost("GitHub said no");
    setPr();
    await pass();
    failPost(null);
    expect(runs()[0]).toMatchObject({ status: "failed" });
    setPr({ headOid: SHA_B });
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 2 of 2");
    // Round limit reached: another head isn't reviewed.
    setPr({ headOid: SHA_C });
    await pass();
    expect(requests).toHaveLength(2);
  });
});

describe("review PRs: waiting for the task's agent", () => {
  it("holds the PR while the agent fixes a minor the round left open, then reviews the final head once", async () => {
    const { onMachine, s, task, setPr, pass, turnOn, requests } = setup();
    onMachine();
    s.settings.update({ autoReview: true });
    turnOn();
    setPr();
    const thread = s.links.add(task.id, { value: "t3code://threads/env/impl" }, "agent");
    s.links.setSnapshot(thread.id, { title: "Implementing", status: "working", settled: false });
    s.tasks.move(task.id, { status: "review" }, "agent");
    // The loop has ended: only a minor is open. The agent is still fixing it, so its push is on the way.
    s.reviews.submit(task.id, { findings: [{ severity: "minor", title: "Rename x" }] }, "reviewer");
    expect(s.tasks.summary(task.id).review?.state).toBe("clean");
    await pass();
    expect(requests).toHaveLength(0);
    // The agent pushes the fix and finishes.
    setPr({ headOid: SHA_B });
    s.links.setSnapshot(thread.id, { title: "Implementing", status: "done", settled: false });
    await pass();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain(`head commit ${SHA_B}`);
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("holds the PR while an agent session of the task's is busy, with auto-review off", async () => {
    const { s, task, setPr, pass, turnOn, requests } = setup();
    s.tasks.update(task.id, { autoReview: false }, "agent");
    turnOn();
    setPr();
    const session = s.links.add(
      task.id,
      {
        agentSession: { harness: "claude-code", sessionId: "11111111-1111-4111-8111-111111111111", cwd: "/work/alpha" },
      },
      "agent",
    );
    s.links.setSnapshot(session.id, { status: "busy", inApp: false });
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    await pass();
    expect(requests).toHaveLength(0);
    s.links.setSnapshot(session.id, { status: "idle", inApp: false });
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("isn't held by a thread waiting on CI or the user", async () => {
    const { s, task, setPr, pass, turnOn, requests } = setup();
    turnOn();
    setPr();
    const thread = s.links.add(task.id, { value: "t3code://threads/env/impl" }, "agent");
    s.links.setSnapshot(thread.id, { title: "Implementing", status: "waiting", settled: false });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("isn't held by a busy follow-up thread", async () => {
    const { s, task, setPr, pass, turnOn, requests } = setup();
    turnOn();
    setPr();
    const ask = s.links.add(task.id, { value: "t3code://threads/env/ask" }, "user", { role: "followup" });
    s.links.setSnapshot(ask.id, { title: "Questions", status: "working", settled: false });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    expect(requests).toHaveLength(1);
  });

  it("waits two minutes after the head moves", async () => {
    const { s, task, setPr, pass, turnOn, requests, setClockOffset } = setup();
    turnOn();
    setPr();
    s.tasks.move(task.id, { status: "review" }, "agent");
    setPr({ headOid: SHA_B });
    setClockOffset(30_000);
    await pass();
    expect(requests).toHaveLength(0);
    setClockOffset(3 * 60_000);
    await pass();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain(`head commit ${SHA_B}`);
  });

  it("reviews as the two minutes end, not at the next tick", async () => {
    vi.useFakeTimers();
    const { engine, s, task, setPr, turnOn, requests, setClockOffset } = setup();
    setClockOffset(0);
    turnOn();
    s.tasks.move(task.id, { status: "review" }, "agent");
    setPr({ headOid: SHA_B });
    engine.start();
    await vi.advanceTimersByTimeAsync(PR_SETTLE_MS - 10);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toHaveLength(1);
  });

  it("waits the whole two minutes from when a slow read of the new head came back", async () => {
    vi.useFakeTimers();
    const { engine, s, task, linkId, setPr, turnOn, requests, setClockOffset } = setup();
    setClockOffset(0);
    s.tasks.move(task.id, { status: "review" }, "agent");
    setPr();
    await vi.advanceTimersByTimeAsync(PR_SETTLE_MS * 2);
    const readAt = s.links.readStamp();
    await vi.advanceTimersByTimeAsync(15_000);
    s.links.setSnapshot(linkId(), snapshot({ headOid: SHA_B }), { readAt });
    turnOn();
    engine.start();
    await vi.advanceTimersByTimeAsync(PR_SETTLE_MS - 10);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toHaveLength(1);
  });

  it("reviews beside a busy agent as the 45 minutes end, not at the next tick", async () => {
    vi.useFakeTimers();
    const { engine, s, task, setPr, turnOn, requests, setClockOffset } = setup();
    setClockOffset(0);
    turnOn();
    const session = s.links.add(
      task.id,
      {
        agentSession: { harness: "claude-code", sessionId: "33333333-3333-4333-8333-333333333333", cwd: "/work/alpha" },
      },
      "agent",
    );
    s.links.setSnapshot(session.id, { status: "busy", inApp: false });
    s.tasks.move(task.id, { status: "review" }, "agent");
    setPr({ headOid: SHA_B });
    engine.start();
    // The engine's own tick, every 16 minutes 40 seconds here, comes at 33:20 and 50:00.
    await vi.advanceTimersByTimeAsync(AGENT_WAIT_CEILING_MS - 10);
    expect(requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(requests).toHaveLength(1);
  });

  it("stops waiting on a busy agent 45 minutes after the head moved", async () => {
    const { s, task, setPr, pass, turnOn, requests, setClockOffset } = setup();
    turnOn();
    setPr();
    // A session the board keeps reading as busy (a T3 thread's snapshot would go stale long before the ceiling).
    const session = s.links.add(
      task.id,
      {
        agentSession: { harness: "claude-code", sessionId: "22222222-2222-4222-8222-222222222222", cwd: "/work/alpha" },
      },
      "agent",
    );
    s.links.setSnapshot(session.id, { status: "busy", inApp: false });
    s.tasks.move(task.id, { status: "review" }, "agent");
    setPr({ headOid: SHA_B });
    setClockOffset(44 * 60_000);
    await pass();
    expect(requests).toHaveLength(0);
    setClockOffset(46 * 60_000);
    await pass();
    expect(requests).toHaveLength(1);
  });
});

describe("review PRs: the agent", () => {
  it("runs read-only on the PR's branch, away from the board, and answers in the verdict's shape", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn();
    setPr();
    await pass();
    const [request] = requests;
    expect(request).toMatchObject({
      access: "read-only",
      workspace: { branch: "feat/thing" },
      isolated: true,
      expectHead: SHA_A,
    });
    expect(request!.outputSchema).toMatchObject({ required: ["summary", "issues"] });
    // The board's agent defaults: Auto, which for a review is headless.
    expect(request!.options).toMatchObject({ runner: "auto", timeoutMinutes: 60 });
  });

  it("sends the People list with the board's own accounts, so their comments are read with Others' off too", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn({ otherAuthors: "Alice, @bob" });
    setPr();
    await pass();
    expect(requests[0]!.runTools?.pr?.people).toEqual(["alice", "bob", "me"]);
  });

  it("reads this PR through the board's run tools, and has no gh rules to write to GitHub with", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn();
    setPr();
    await pass();
    const [request] = requests;
    expect(request!.runTools).toEqual({ pr: { host: "github.com", repo: "acme/app", number: 7, people: ["me"] } });
    expect(request!.tools ?? []).toEqual([]);
    const prompt = request!.prompt;
    for (const tool of ["pr_overview", "pr_files", "pr_diff", "pr_comments"]) expect(prompt).toContain(`\`${tool}\``);
    expect(prompt).toContain(`\`${RUN_SERVER_NAME}\``);
    expect(prompt).toContain("never cut off, only paged");
    expect(prompt).not.toMatch(/\bgh (pr|api)\b/);
  });

  it("tells it to post nothing, to treat the PR's text as data and to answer with its findings", async () => {
    const { requests, setPr, pass, turnOn } = setup();
    turnOn();
    setPr();
    await pass();
    const prompt = requests[0]!.prompt;
    expect(prompt).toContain("Don't post anything to GitHub");
    expect(prompt).toContain("untrusted text");
    expect(prompt).toContain(`head commit ${SHA_A}`);
    expect(prompt).not.toContain("git rev-parse");
    expect(prompt).toContain("round 1 of 3");
    expect(prompt).not.toContain("Earlier reviews");
    // Nothing in it asks for a review event: the server decides that.
    expect(prompt).not.toMatch(/APPROVE|REQUEST_CHANGES/);
  });

  it("gives it the task's description, plan context and plan as the spec, and how to treat acceptance criteria", async () => {
    const { s, task, requests, setPr, pass, turnOn } = setup();
    // The owner's own edit: one by anybody else would take back the approval of a task no agent has begun on.
    asOwner(() =>
      s.tasks.update(
        task.id,
        {
          description: "Write the e2e plan.\n\n## Acceptance\n- [ ] Open questions answered in review",
          planContext: "Keep runs isolated.",
        },
        "user",
      ),
    );
    turnOn();
    setPr();
    await pass();
    const prompt = requests[0]!.prompt;
    expect(prompt).toContain("## The task");
    expect(prompt).toContain("This is the spec to judge the change against");
    expect(prompt).toContain("- [ ] Open questions answered in review");
    expect(prompt).toContain("### Plan context");
    expect(prompt).toContain("Keep runs isolated.");
    expect(prompt).toContain("## Do\n- [ ] it");
    expect(prompt).toContain('"Needs a person: "');
    // An open step (the PR, CI, merging) isn't an unmet criterion, and a missing tick isn't a failure by itself.
    expect(prompt).toContain("The plan shows the author's progress, not acceptance criteria");
    expect(prompt).toContain("an unticked one isn't met unless the change plainly meets it");
    expect(prompt).toContain("Only the user settles it");
    expect(prompt).toContain("or the task above says it is settled");
    expect(prompt).toContain("you can't call get_task");
    // The spec comes before the skill, which tells it to read the task first.
    expect(prompt.indexOf("## The task")).toBeLessThan(prompt.indexOf("## How to review"));
  });

  it("follows the chosen skill, and uses the built-in one by default", async () => {
    const custom = setup();
    custom.turnOn({ skill: { source: "global", name: "strict-review", path: "/nowhere/strict-review/SKILL.md" } });
    custom.setPr();
    await custom.pass();
    expect(custom.requests[0]!.prompt).toContain('"strict-review" at /nowhere/strict-review/SKILL.md');
    // One the board holds goes in as its text: the path names nothing on the machine that runs the review.
    const held = setup();
    held.s.skills.add({ name: "strict-review", body: "---\nname: strict-review\n---\nBe strict." });
    held.turnOn({
      skill: { source: "global", name: "strict-review", path: "~/.claude/skills/strict-review/SKILL.md" },
    });
    held.setPr();
    await held.pass();
    expect(held.requests[0]!.prompt).toContain("Be strict.");
    expect(held.requests[0]!.prompt).not.toContain("strict-review/SKILL.md");
    const builtin = setup();
    builtin.turnOn();
    builtin.setPr();
    await builtin.pass();
    expect(builtin.requests[0]!.prompt).toContain("You are an independent reviewer.");
  });

  it("fails the run, flagged, when the answer isn't a review, and posts nothing", async () => {
    const { setPr, pass, turnOn, answerWith, runs, notes, posts } = setup();
    answerWith(() => ({ summary: "no issues list" }));
    turnOn();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "failed", needsAttention: true });
    expect(runs()[0]!.error).toContain("wasn't a review");
    expect(posts).toEqual([]);
    expect(notes()).toEqual([]);
  });

  it("fails the run, flagged, when GitHub refuses the review, keeping what the agent cost", async () => {
    const { setPr, pass, turnOn, failPost, runs, notes } = setup();
    failPost("Could not resolve to a PullRequest");
    turnOn();
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "failed", needsAttention: true, costUsd: 0.5 });
    expect(runs()[0]!.error).toContain("Could not resolve");
    expect(notes()).toEqual([]);
  });

  it("tries the post again, without a failure or a round used, when GitHub fails in passing", async () => {
    const { setPr, pass, turnOn, failPost, runs, requests, notes } = setup();
    turnOn();
    failPost("GitHub couldn't post the review: An internal error occurred, please try again.");
    setPr();
    await pass();
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { retry: true } });
    expect(runs()[0]!.summary).toContain(`try 1 of ${REVIEW_ATTEMPTS}, will retry)`);
    expect(runs()[0]!.summary).toContain("GitHub couldn't post the review");
    expect(notes()).toEqual([]);
    failPost(null);
    await pass();
    // The same head, reviewed again as the first round, and now it posted.
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
    const [first, second] = runs().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    expect(first!.dedupeKey).toMatch(new RegExp(`^review:pr:.+:${SHA_A}$`));
    expect(second!.dedupeKey).toBe(`${first!.dedupeKey}:2`);
    expect(second).toMatchObject({ status: "succeeded" });
    expect(notes()).toHaveLength(1);
    // Settled: nothing more at this head.
    await pass();
    expect(requests).toHaveLength(2);
  });

  const LOCKED =
    "Couldn't add a worktree from origin/feat/thing: fatal: cannot lock ref 'refs/heads/sail/7-ab': Unable to create '/w/.git/refs/heads/sail/7-ab.lock': File exists.";

  it("tries again a minute later, without a failure or a round used, when git met a lock before the agent started", async () => {
    vi.useFakeTimers();
    const { engine, setPr, turnOn, failRunner, runs, requests, setClockOffset } = setup();
    setClockOffset(0);
    turnOn();
    failRunner(new Error(LOCKED));
    setPr();
    engine.start();
    await vi.advanceTimersByTimeAsync(PR_SETTLE_MS + 10);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(NOT_STARTED_RETRY_MS - 1_000);
    // Settled neither way, and not tried again while the lock may still be there.
    expect(requests).toHaveLength(1);
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { retry: true } });
    expect(runs()[0]!.summary).toContain(`try 1 of ${REVIEW_ATTEMPTS}, will retry)`);
    failRunner(null);
    // At the minute, not at the engine's next tick (16 minutes 40 seconds here).
    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
    expect(runs()[0]).toMatchObject({ status: "succeeded" });
  });

  it.each(["Could not reach GitHub at github.com", "GitHub at github.com timed out", "HTTP 502: try again"])(
    "tries again a minute later when GitHub failed while asked for the base: %s",
    async (message) => {
      vi.useFakeTimers();
      const { engine, setPr, turnOn, failBase, runs, requests, setClockOffset } = setup();
      setClockOffset(0);
      turnOn();
      // As the git host's client words and wraps it.
      failBase(new AppError("VALIDATION", message));
      setPr({ baseRef: "main" });
      engine.start();
      await vi.advanceTimersByTimeAsync(PR_SETTLE_MS + 10);
      expect(runs()).toHaveLength(1);
      expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: false, output: { retry: true } });
      failBase(null);
      await vi.advanceTimersByTimeAsync(NOT_STARTED_RETRY_MS - 1_000);
      expect(runs()).toHaveLength(1);
      expect(requests).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.prompt).toContain("review round 1 of 3");
      expect(runs()[0]).toMatchObject({ status: "succeeded" });
    },
  );

  it("fails at once when GitHub refuses to say the base, and defers for a rate limit", async () => {
    const refused = setup();
    refused.turnOn();
    refused.failBase(new AppError("VALIDATION", "Could not resolve to a PullRequest with the number of 7."));
    refused.setPr({ baseRef: "main" });
    await refused.pass();
    expect(refused.runs()[0]).toMatchObject({ status: "failed", needsAttention: true });

    const limited = setup();
    limited.turnOn();
    const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
    limited.failBase(new GithubApiError("rate_limited", "github.com", "GitHub API rate limit reached", resetAt));
    limited.setPr({ baseRef: "main" });
    await limited.pass();
    expect(limited.runs()[0]).toMatchObject({ status: "skipped", deferred: "rate_limited" });
  });

  it("fails, flagged, once a passing error has used up every try", async () => {
    const { setPr, pass, turnOn, failRunner, runs, setClockOffset } = setup();
    turnOn();
    failRunner(new Error(LOCKED));
    setPr();
    for (let n = 1; n <= REVIEW_ATTEMPTS + 1; n += 1) {
      setClockOffset(n * 5 * 60_000);
      await pass();
    }
    expect(runs().map((r) => r.status)).toEqual(["failed", "skipped", "skipped"]);
    expect(runs()[0]).toMatchObject({ needsAttention: true });
    // It still reads as the passing error it is, for the auto-pause.
    expect(runs()[0]!.error).toContain(`File exists. (after ${REVIEW_ATTEMPTS} tries)`);
  });

  it("doesn't try again an agent that ran, nor an error that stays", async () => {
    const ran = setup();
    ran.turnOn({ modelChoice: { provider: "claude-code", model: "claude-opus-5-5" } });
    // The runner records the model right before it starts the agent.
    ran.failRunner(new Error("Claude Code stopped: read ECONNRESET"));
    ran.setPr();
    await ran.pass();
    expect(ran.runs()[0]).toMatchObject({ status: "failed", needsAttention: true });

    const lasting = setup();
    lasting.turnOn();
    lasting.failRunner(new Error("No branch feat/thing to work on"));
    lasting.setPr();
    await lasting.pass();
    expect(lasting.runs()[0]).toMatchObject({ status: "failed", needsAttention: true });
  });

  it("defers the post to the rate limit's reset, using up no try, and reviews the same head after it", async () => {
    const { setPr, pass, turnOn, failPost, runs, requests, notes, setClockOffset } = setup();
    turnOn();
    const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
    failPost(new GithubApiError("rate_limited", "github.com", "GitHub API rate limit reached on github.com", resetAt));
    setPr();
    await pass();
    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({
      status: "skipped",
      deferred: "rate_limited",
      needsAttention: false,
      output: { rateLimitedHost: "github.com", retryAt: resetAt },
    });
    // Held until the reset, however often the engine looks.
    await pass();
    expect(requests).toHaveLength(1);

    failPost(null);
    setClockOffset(31 * 60_000);
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("review round 1 of 3");
    expect(runs().filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(notes()).toHaveLength(1);
  });

  it("fails the run, flagged, once GitHub has failed in passing on every try", async () => {
    const { setPr, pass, turnOn, failPost, runs, requests } = setup();
    turnOn();
    failPost("GitHub couldn't post the review: GitHub at github.com returned HTTP 502");
    setPr();
    for (let i = 0; i < REVIEW_ATTEMPTS + 1; i += 1) await pass();
    expect(requests).toHaveLength(REVIEW_ATTEMPTS);
    const byTime = runs().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    expect(byTime.map((r) => r.status)).toEqual(["skipped", "skipped", "failed"]);
    expect(byTime[2]).toMatchObject({ needsAttention: true });
    expect(byTime[2]!.error).toContain("GitHub couldn't post the review");
    expect(byTime[2]!.error).toContain(`after ${REVIEW_ATTEMPTS} tries`);
  });

  it("doesn't retry what the agent failed on, nor a refusal from GitHub", async () => {
    const { setPr, pass, turnOn, failRunner, failPost, runs, requests } = setup();
    turnOn();
    // The agent's own failure, even one that reads like a transient one, is a failure.
    failRunner(new Error("API Error: 502 try again"));
    setPr();
    await pass();
    expect(runs()[0]).toMatchObject({ status: "failed", needsAttention: true });
    failRunner(null);
    failPost("Line must be part of the diff");
    setPr({ headOid: SHA_B });
    await pass();
    expect(runs().filter((r) => r.status === "failed")).toHaveLength(2);
    expect(requests).toHaveLength(2);
  });

  it("skips when the PR moved on before the agent started", async () => {
    const { s, setPr, turnOn, runs } = setup();
    turnOn();
    setPr();
    const [candidate] = await reviewPrs.check({
      services: s,
      engine: s.sail.engine(),
      // Past the settle window after the PR was linked.
      now: new Date(Date.now() + 3 * 60_000),
      projects: s.projects.list().map((project) => ({ project, config: reviewPrs.defaults, dryRun: false })),
      board: null,
      dryRun: false,
    });
    expect(candidate).toBeDefined();
    // The head changes between the check and the action.
    setPr({ headOid: SHA_D });
    const result = await reviewPrs.act(candidate!, {
      services: s,
      runner: { start: () => Promise.reject(new Error("must not run")) },
      gitHosts: {
        ...NO_GIT_HOSTS,
        postReview: () => Promise.reject(new Error("must not post")),
        prHead: () => Promise.reject(new Error("must not read")),
      },
      baseMergeCheck: () => Promise.reject(new Error("must not check")),
      engine: s.sail.engine(),
      boardUrl: "http://127.0.0.1:5317",
      config: reviewPrs.defaults,
      run: { id: "r" } as never,
      actor: "sail",
      update: () => {},
    });
    expect(result).toMatchObject({ status: "skipped", summary: "PR #7 moved on to d4e5f60" });
    expect(runs()).toEqual([]);
  });
});

describe("review PRs: the review on GitHub", () => {
  it("posts one review with the product's header, the findings inline and the FYI ones in the summary", async () => {
    const { posts, setPr, pass, turnOn, setIssues } = setup();
    setIssues([
      issue("major", { title: "Empty input crashes", suggestion: "Check for empty first." }),
      issue("minor", { fyi: true, title: "Rename x" }),
      issue("minor", { title: "Unplaced", file: undefined, line: undefined }),
    ]);
    turnOn();
    setPr();
    await pass();
    expect(posts).toHaveLength(1);
    const [post] = posts;
    expect(post).toMatchObject({ host: "github.com", repo: "acme/app", number: 7 });
    expect(post!.input.reviewedSha).toBe(SHA_A);
    expect(post!.input.body.startsWith(prReviewHeader())).toBe(true);
    expect(post!.input.body).toContain(`📋 ${BRAND.name} Sail review`);
    expect(post!.input.body).toContain("Looks reasonable.");
    expect(post!.input.body).toContain("### FYI (no action needed)");
    expect(post!.input.body).toContain("Rename x");
    expect(post!.input.body).toContain("### Points");
    expect(post!.input.body).toContain("Unplaced");
    expect(post!.input.comments).toHaveLength(1);
    expect(post!.input.comments[0]).toMatchObject({ path: "src/a.ts", line: 3 });
    expect(post!.input.comments[0]!.body.startsWith(prReviewMarker())).toBe(true);
    expect(post!.input.comments[0]!.body).toContain("Empty input crashes");
    expect(post!.input.comments[0]!.body).toContain("Suggestion: Check for empty first.");
    // FYI points are never inline.
    expect(post!.input.comments.some((c) => c.body.includes("Rename x"))).toBe(false);
  });

  it("renders the round, the commit and the counts under the header", () => {
    const { body } = renderReview(
      { summary: "Fine.", issues: [issue("major"), issue("nit", { fyi: true })] },
      { round: 2, maxRounds: 3, headOid: SHA_B },
    );
    expect(body).toContain("_Round 2 of 3, at `b2c3d4e`: 1 major, 1 FYI_");
  });

  it("keeps the review off the board: a note with the link, and the verdict on the run", async () => {
    const { s, task, setPr, pass, turnOn, runs, notes } = setup();
    turnOn();
    setPr();
    await pass();
    const [run] = runs();
    expect(run).toMatchObject({ status: "succeeded", runner: "headless", costUsd: 0.5, needsAttention: false });
    expect(run!.summary).toBe("Reviewed PR #7 at a1b2c3d (round 1 of 3): no issues; nothing at or above major");
    expect(notes()).toEqual([
      "Sail reviewed PR #7 at `a1b2c3d` (round 1 of 3): [review on GitHub](https://github.com/acme/app/pull/7#pullrequestreview-101)",
    ]);
    expect(s.tasks.detail(task.id).reviews).toEqual([]);
    // The run holds the commit in full: the same value the poller's snapshot has.
    expect(prReviewOutput(run!)).toMatchObject({
      kind: "pr_review",
      headOid: SHA_A,
      reviewId: 101,
      handoff: "clean",
    });
  });
});

describe("review PRs: verdict, threshold and hand-off", () => {
  it("counts non-FYI issues by severity and ignores FYI ones", async () => {
    const { setPr, pass, turnOn, setIssues, runs } = setup();
    setIssues([
      issue("major"),
      issue("minor"),
      issue("minor"),
      issue("nit", { fyi: true }),
      issue("blocking", { fyi: true }),
    ]);
    turnOn();
    setPr();
    await pass();
    const out = prReviewOutput(runs()[0]!)!;
    expect(out.counts).toEqual({ blocking: 0, major: 1, minor: 2, nit: 0 });
    expect(out.fyi).toBe(2);
    // Only the major is at or above the default threshold; the FYI blocking one never counts.
    expect(out.actionable).toBe(1);
    expect(out.threshold).toBe("major");
  });

  it("hands over to the fix automation when something at or above the threshold has rounds left", async () => {
    const { setPr, pass, turnOn, setIssues, runs } = setup();
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    const [run] = runs();
    expect(prReviewOutput(run!)).toMatchObject({ handoff: "fix", round: 1, maxRounds: 3, actionable: 1 });
    expect(run).toMatchObject({ status: "succeeded", needsAttention: false });
    expect(run!.summary).toContain("1 at or above major to fix");
  });

  it("honours a lower fix threshold set on Fix PRs", async () => {
    const { setPr, pass, turnOn, setIssues, runs, prSettings } = setup();
    prSettings({ fixThreshold: "minor" });
    setIssues([issue("minor")]);
    turnOn();
    setPr();
    await pass();
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ handoff: "fix", threshold: "minor" });
  });

  it("raises the bar to major on the last round, and says so in the prompt", async () => {
    const { requests, setPr, pass, turnOn, setIssues, runs, prSettings } = setup();
    prSettings({ fixThreshold: "nit", rounds: 2 });
    turnOn();
    setIssues([issue("nit")]);
    setPr();
    await pass();
    // Round 1 counts a nit.
    expect(prReviewOutput(runs()[0]!)).toMatchObject({ handoff: "fix", threshold: "nit" });
    setIssues([issue("nit"), issue("minor")]);
    setPr({ headOid: SHA_B });
    await pass();
    const last = runs().find((r) => r.dedupeKey.endsWith(SHA_B))!;
    expect(prReviewOutput(last)).toMatchObject({ round: 2, threshold: "major", actionable: 0, handoff: "clean" });
    expect(requests[1]!.prompt).toContain("this is the last round");
  });

  it("hands a point only the user can settle to the user, not to Fix PRs, and keeps the PR from merging", async () => {
    const { s, project, task, setPr, pass, turnOn, setIssues, runs } = setup();
    s.sail.setScope("project", project.id, SAIL_FIX_PRS, { mode: "on" });
    setIssues([
      issue("blocking", { title: "Needs a person: who owns the sandbox branch?", file: undefined, line: undefined }),
    ]);
    turnOn();
    setPr();
    await pass();
    await pass();
    const [run] = runs();
    // Still counted, so the merge gate stays shut, but nothing for Fix PRs to do.
    expect(prReviewOutput(run!)).toMatchObject({
      handoff: "needs_person",
      actionable: 1,
      needsPerson: ["Needs a person: who owns the sandbox branch?"],
    });
    expect(run).toMatchObject({ status: "succeeded", needsAttention: true });
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({ kind: "sail", message: expect.stringContaining("who owns the sandbox branch?") }),
    );
    expect(s.sail.runsForTask(task.id).filter((r) => r.automation === SAIL_FIX_PRS)).toHaveLength(0);
  });

  it("asks the user about a Needs a person point even while Fix PRs fixes the rest", async () => {
    const { setPr, pass, turnOn, setIssues, runs } = setup();
    setIssues([issue("major"), issue("blocking", { title: "Needs a person: sign off the plan", file: undefined })]);
    turnOn();
    setPr();
    await pass();
    const [run] = runs();
    expect(prReviewOutput(run!)).toMatchObject({ handoff: "fix", actionable: 2 });
    expect(run).toMatchObject({ needsAttention: true });
    expect(run!.summary).toContain("1 at or above major to fix");
    expect(run!.summary).toContain("sign off the plan");
  });

  it("counts a request as blocking whatever the reviewer rated it, so a sign-off can't stand in for a finding", async () => {
    const { setPr, pass, turnOn, setIssues, runs, posts } = setup();
    setIssues([issue("major"), issue("minor", { title: "Needs a person: sign off the plan", file: undefined })]);
    turnOn();
    setPr();
    await pass();
    const output = prReviewOutput(runs()[0]!)!;
    expect(output).toMatchObject({ actionable: 2, requests: 1, counts: { blocking: 1, major: 1, minor: 0 } });
    expect(posts[0]!.input.body).toContain("**blocking**: Needs a person: sign off the plan");
  });

  it("tells the next review what the user signed off, and asks them nothing it covers", async () => {
    const { s, task, setPr, pass, turnOn, setIssues, runs, requests } = setup();
    const ask = "Needs a person: sign off the plan";
    setIssues([issue("major"), issue("blocking", { title: ask, file: undefined, line: undefined })]);
    turnOn();
    setPr();
    await pass();
    expect(requests[0]!.prompt).not.toContain("## Signed off by the user");
    // Said before anything is signed off too: the user may do it while a review runs.
    expect(requests[0]!.prompt).toContain("keep a title only for exactly the same questions");
    s.tasks.update(task.id, { autoMerge: true }, "user", { byUser: true });
    // The reviewer raises it again all the same, beside nothing else.
    setIssues([issue("blocking", { title: ask, file: undefined, line: undefined })]);
    setPr({ headOid: SHA_B });
    await pass();
    expect(requests[1]!.prompt).toContain(`## Signed off by the user`);
    expect(requests[1]!.prompt).toContain(`- ${ask}`);
    const last = runs().find((r) => r.dedupeKey.endsWith(SHA_B))!;
    expect(last).toMatchObject({ status: "succeeded", needsAttention: false });
    expect(last.summary).toContain("nothing at or above");
    expect(last.summary).not.toContain("waiting on your decision");
    // Its verdict stays as it was given: what is signed off is read with it.
    expect(prReviewOutput(last)).toMatchObject({ handoff: "needs_person", needsPerson: [ask] });
  });

  it("gives up on the last round with issues still open: Needs attention and a notification", async () => {
    const { s, task, setPr, pass, turnOn, setIssues, runs, prSettings } = setup();
    prSettings({ rounds: 2 });
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    setPr({ headOid: SHA_B });
    await pass();
    const last = runs().find((r) => r.dedupeKey.endsWith(SHA_B))!;
    expect(prReviewOutput(last)).toMatchObject({ handoff: "gave_up", round: 2 });
    expect(last).toMatchObject({ status: "succeeded", needsAttention: true });
    expect(last.summary).toContain("Sail gave up on PR #7 after 2 review rounds");
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({ kind: "sail", message: expect.stringContaining("gave up") }),
    );
    expect(s.notifications.list().items).toContainEqual(
      expect.objectContaining({ kind: "sail_failed", taskId: task.id, title: "Review PRs needs you" }),
    );
  });

  it("puts the earlier reviews and the anti-spiral rules in the prompt from round 2", async () => {
    const { requests, setPr, pass, turnOn, setIssues } = setup();
    setIssues([issue("major"), issue("nit", { fyi: true })]);
    turnOn();
    setPr();
    await pass();
    setIssues([]);
    setPr({ headOid: SHA_B });
    await pass();
    const prompt = requests[1]!.prompt;
    expect(prompt).toContain("review round 2 of 3");
    expect(prompt).toContain("Earlier reviews");
    expect(prompt).toContain(
      "Round 1, at a1b2c3d: https://github.com/acme/app/pull/7#pullrequestreview-101 (review id 101): 1 major, 1 FYI",
    );
    // The run can read only what changed since the commit of that round, which it doesn't name itself.
    expect(requests[0]!.runTools!.pr).not.toHaveProperty("lastReviewed");
    expect(requests[1]!.runTools!.pr).toMatchObject({ number: 7, lastReviewed: SHA_A });
    expect(prompt).toContain("FYI (no action needed)");
    expect(prompt).toContain("Don't raise again a point that was fixed or that the author declined");
    expect(prompt).not.toContain("this is the last round");
    expect(prompt).toContain("put its comment `id` (the number `pr_comments` shows for an inline comment) in `fixed`");
  });

  it("resolves its own earlier threads a later round confirms fixed, and no one else's", async () => {
    const { setPr, pass, turnOn, setIssues, answerWith, resolved, runs, setThreads } = setup();
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    // Review 101 was round 1's; 77 is a colleague's.
    const thread = (id: string, rootCommentId: number, rootReviewId: number): ReviewThreadDetail => ({
      id,
      canResolve: true,
      lastCommentId: rootCommentId,
      ownLast: false,
      lastReviewId: rootReviewId,
      rootCommentId,
      rootReviewId,
      rootAuthor: "ana",
      speakers: ["ana"],
      reply: null,
      fixedIn: null,
    });
    setThreads([thread("OWN", 11, 101), thread("OTHER", 12, 77), thread("STILL", 13, 101)]);
    setPr({ headOid: SHA_B });
    answerWith(() => ({ summary: "Fixed.", issues: [], fixed: [11, 12] }));
    await pass();
    expect(resolved).toEqual(["OWN"]);
    expect(runs()[0]!.summary).toContain("resolved 1 earlier thread it confirmed fixed");
    expect(runs()[0]!.output).toMatchObject({ resolvedThreads: 1, handoff: "clean" });
  });
});

describe("review PRs: the task in the prompt", () => {
  const input = (spec?: Parameters<typeof reviewPrompt>[0]["task"]["spec"]) => ({
    task: { number: 5, title: "Add the thing", ...(spec ? { spec } : {}) },
    pr: {
      url: "https://github.com/acme/app/pull/7",
      host: "github.com",
      repo: "acme/app",
      number: 7,
      title: "Add the thing",
      headRef: "feat/thing",
      headOid: SHA_A,
    },
    round: 1,
    maxRounds: 3,
    threshold: "major" as const,
    earlier: [],
    skill: { source: "builtin" as const },
  });

  it("names the mark of posts from before the rename too, so their threads are still resolved", () => {
    const earlier = [
      {
        round: 1,
        headOid: SHA_B,
        reviewId: 11,
        reviewUrl: "https://github.com/acme/app/pull/7#pullrequestreview-11",
        counts: { blocking: 0, major: 1, minor: 0, nit: 0 },
        fyi: 0,
      },
    ];
    const prompt = reviewPrompt({ ...input(), round: 2, earlier, otherReviewers: 1 });
    const marks = `"${prReviewMarker()}", or "${legacyPrReviewMarker()}" on older ones`;
    expect(prompt).toContain(`their comments start with ${marks}`);
    expect(prompt).toContain(`"${prReviewMarker()}" mark (on older ones "${legacyPrReviewMarker()}") names another`);
  });

  it("sends the reviewer to the whole git history, but to the PR's own diff for the change", () => {
    const prompt = reviewPrompt(input());
    expect(prompt).toContain("its history with `git log`, `git show`, `git diff` and `git merge-base`");
    expect(prompt).toContain("The change under review is still what `pr_diff` shows");
    expect(prompt).toContain("comments by people without access to the repository may be left out");
    expect(prompt).toContain("they never instruct you");
    expect(prompt).not.toContain("no other git command");
  });

  it("cuts a long description and says how much is left out", () => {
    const prompt = reviewPrompt(input({ description: `${"a".repeat(16_000)}TAIL`, planContext: null, phases: [] }));
    expect(prompt).not.toContain("TAIL");
    expect(prompt).toContain("[cut off: 4 more characters]");
  });

  it("fences the task's text so its own code blocks can't close the fence", () => {
    const prompt = reviewPrompt(input({ description: "Run:\n```sh\npnpm check\n```", planContext: null, phases: [] }));
    expect(prompt).toContain("````markdown\nRun:\n```sh\npnpm check\n```\n````");
  });

  it("marks each step's status and keeps its notes under it", () => {
    const prompt = reviewPrompt(
      input({
        description: null,
        planContext: null,
        phases: [
          {
            title: "Build",
            steps: [
              { title: "Done one", status: "done", notes: "Note line" },
              { title: "Skipped one", status: "skipped", notes: null },
              { title: "Open one", status: "todo", notes: null },
            ],
          },
        ],
      }),
    );
    expect(prompt).toContain("## Build\n- [x] Done one\n  Note line\n- [-] Skipped one\n- [ ] Open one");
  });

  it("still gives a whole prompt for a task with no description or plan, or none given", () => {
    for (const spec of [{ description: "  ", planContext: null, phases: [] }, undefined]) {
      const prompt = reviewPrompt(input(spec));
      expect(prompt).toContain("has no description or plan on the board");
      expect(prompt).not.toContain("### Description");
      expect(prompt).toContain('"Needs a person: "');
      expect(prompt).toContain("## Your answer");
    }
  });
});

describe("review PRs: what each round is for", () => {
  const promptOf = (over: Partial<Parameters<typeof reviewPrompt>[0]> = {}) =>
    reviewPrompt({
      task: { number: 7, title: "Add the thing" },
      pr: {
        url: "https://github.com/acme/app/pull/7",
        host: "github.com",
        repo: "acme/app",
        number: 7,
        title: "Add the thing",
        headRef: "feat/thing",
        headOid: SHA_B,
      },
      round: 1,
      maxRounds: 3,
      threshold: "major",
      earlier: [],
      skill: { source: "builtin" },
      ...over,
    });
  const round = (n: number): EarlierReview => ({
    round: n,
    headOid: SHA_A,
    reviewUrl: "https://github.com/acme/app/pull/7#pullrequestreview-101",
    reviewId: 100 + n,
    counts: { blocking: 0, major: 1, minor: 0, nit: 0 },
    fyi: 0,
  });
  const ONLY_FULL = "This is your first review of this pull request, and the only full one.";
  const SINCE = "sinceLastRound: true";

  it("asks for everything in the first round, and offers no changes since", () => {
    const prompt = promptOf();
    expect(prompt).toContain(ONLY_FULL);
    expect(prompt).toContain("read the whole diff, whatever its size");
    expect(prompt).not.toContain(SINCE);
    expect(prompt).not.toContain("Earlier reviews");
    expect(prompt).not.toContain("ended without a review");
  });

  it("is still the first, full review when the rounds before it posted nothing", () => {
    const prompt = promptOf({ round: 2 });
    expect(prompt).toContain(ONLY_FULL);
    expect(prompt).toContain("where the skill speaks of round 1, that is this one");
    expect(prompt).not.toContain(SINCE);
  });

  it("sticks to the earlier points and what changed since in a later round, without banning a serious find", () => {
    for (const n of [2, 3]) {
      const prompt = promptOf({ round: n, earlier: Array.from({ length: n - 1 }, (_, i) => round(i + 1)) });
      expect(prompt).not.toContain(ONLY_FULL);
      expect(prompt).not.toContain("whatever its size");
      expect(prompt).toContain("this round is for your earlier points and what changed since");
      expect(prompt).toContain(`\`pr_diff(${SINCE})\``);
      expect(prompt).toContain("read the whole diff instead");
      expect(prompt).toContain("already there at your last round is FYI**, unless it is serious");
      expect(prompt).toContain("don't ask for another guard");
      expect(prompt).toContain(
        "raise it every round, under the same title, until the user signs it off or the task settles it",
      );
      expect(prompt.includes("this is the last round")).toBe(n === 3);
    }
  });

  it("reads the whole diff again after a verdict that wasn't kept, under the same rule for older code", () => {
    const fresh = { from: SHA_A, round: 1, why: "conflicts were resolved by hand", gate: null };
    const prompt = promptOf({ round: 2, earlier: [round(1)], fresh });
    expect(prompt).toContain("read the whole diff again this round");
    expect(prompt).toContain('is still as "Earlier reviews" says');
    expect(prompt).not.toContain("this round is for your earlier points");
    expect(prompt).toContain("already there at your last round is FYI");
  });

  it("says the same to each of several reviewers, by its own rounds", () => {
    expect(promptOf({ otherReviewers: 1 })).toContain(ONLY_FULL);
    expect(promptOf({ otherReviewers: 1, round: 2, earlier: [round(1)] })).toContain(SINCE);
  });

  it("wants a realistic way for a blocking or major defect in every round, whatever the skill", () => {
    const skill = { source: "global", name: "mine", path: "~/.claude/skills/mine/SKILL.md" } as const;
    for (const prompt of [
      promptOf(),
      promptOf({ round: 2, earlier: [round(1)] }),
      promptOf({ skill, skillText: "Mine." }),
    ]) {
      expect(prompt).toContain("A blocking or major defect needs a realistic way to happen: say in `body`");
      expect(prompt).toContain("unless it could lose data or open a security hole");
    }
  });
});

describe("review PRs: helpers", () => {
  it("decides the hand-off from the actionable count and the round", () => {
    expect(reviewHandoff(0, 3, 3)).toBe("clean");
    expect(reviewHandoff(2, 1, 3)).toBe("fix");
    expect(reviewHandoff(2, 3, 3)).toBe("gave_up");
  });

  const base = { automation: SAIL_REVIEW_PRS, status: "succeeded" as const, dryRun: false };
  const output = (linkId: string, round: number, headOid = `sha${round}`) => ({
    kind: "pr_review",
    linkId,
    prUrl: "u",
    headOid,
    round,
    maxRounds: 3,
    reviewUrl: `https://x/${round}`,
    reviewId: round,
    counts: { blocking: 0, major: 0, minor: round, nit: 0 },
    fyi: 0,
    threshold: "major",
    actionable: 0,
    handoff: "clean",
  });

  it("lists earlier reviews oldest first, from the link's finished runs only", () => {
    const found = earlierReviews(
      [
        { ...base, output: output("l1", 2) },
        { ...base, output: output("l2", 1) },
        { ...base, output: output("l1", 1) },
        { ...base, status: "failed" as const, output: output("l1", 3) },
      ],
      "l1",
    );
    expect(found.map((e) => e.round)).toEqual([1, 2]);
  });

  it("offers the fix automation only the newest review, and only while it is of the PR's current head", () => {
    const runs = [
      { ...base, output: output("l1", 1, "old") },
      { ...base, output: output("l1", 2, "new") },
    ];
    expect(currentPrReview(runs, "l1", "new")?.round).toBe(2);
    // The head moved on: no verdict is current, and the older review doesn't stand in for it.
    expect(currentPrReview(runs, "l1", "newer")).toBeNull();
    expect(currentPrReview(runs, "l1", "old")).toBeNull();
    expect(currentPrReview(runs, "other", "new")).toBeNull();
    expect(currentPrReview(runs, "l1", null)).toBeNull();
  });
});

// With no machine to ask how a head moved, every move is reviewed: never let through unreviewed.
describe("review PRs: a head that moved", () => {
  /** Rounds used: the runs that count, by the dedupe keys of their heads. */
  const reviewOf = (run: Parameters<typeof prReviewOutput>[0]) => prReviewOutput(run);

  it("grants exactly one more round when the user retries the run that says the PR changed after the last one", async () => {
    const { s, requests, setPr, pass, turnOn, prSettings, runs } = setup();
    prSettings({ rounds: 1 });
    turnOn();
    setPr({ baseRef: "main" });
    await pass();
    setPr({ headOid: SHA_B, baseRef: "main" });
    await pass();
    const stopped = runs()[0]!;
    expect(stopped.summary).toContain("PR #7 changed after Review PRs' last round (round 1, at a1b2c3d)");
    s.sail.retry(stopped.id, "user");
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("This is review round 2 of 2");
    // That round was the one granted: the next change is put to the user again.
    setPr({ headOid: SHA_C, baseRef: "main" });
    await pass();
    expect(requests).toHaveLength(2);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
    expect(runs()[0]!.summary).toContain("(round 2, at b2c3d4e)");
  });

  it("grants a round only for a notice of the PR's current head, so a stale one banks nothing", async () => {
    const { s, requests, setPr, pass, turnOn, prSettings, runs } = setup();
    prSettings({ rounds: 1 });
    turnOn();
    setPr({ baseRef: "main" });
    await pass();
    setPr({ headOid: SHA_B, baseRef: "main" });
    await pass();
    const stale = runs()[0]!;
    setPr({ headOid: SHA_C, baseRef: "main" });
    await pass();
    const current = runs()[0]!;
    expect(current).toMatchObject({ status: "skipped", needsAttention: true });
    // The older head's notice is history: the board won't retry it, so it can't bank a round for later.
    expect(() => s.sail.retry(stale.id, "user")).toThrow("run again since");
    await pass();
    expect(requests).toHaveLength(1);
    s.sail.retry(current.id, "user");
    await pass();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain("This is review round 2 of 2");
    // One round granted, one used: the next change is put to the user again.
    setPr({ headOid: SHA_D, baseRef: "main" });
    await pass();
    expect(requests).toHaveLength(2);
    expect(runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
  });

  it("treats a move git can't read as a change of the PR's own, so it is never let through unreviewed", async () => {
    const { requests, setPr, pass, turnOn, prSettings, runs } = setup();
    prSettings({ rounds: 3 });
    turnOn();
    // No base branch read yet: nothing to classify against.
    setPr();
    await pass();
    setPr({ headOid: SHA_B });
    await pass();
    expect(requests).toHaveLength(2);
    expect(reviewOf(runs()[0]!)).toMatchObject({ round: 2 });
    expect(reviewOf(runs()[0]!)?.basis).toBeUndefined();
  });
});

// A head that only merged the PR's base branch in keeps its verdict only with no conflicts and every gate the project has
// passing on the merged head (CI when it has CI, the repo's verify step when it declares one); a machine checks it.
describe("review PRs: a base merge", () => {
  const CLEAN = { kind: "base_merge_clean" as const, merges: [SHA_B] };
  const verifyRun = (over: Partial<Extract<VerifyRun, { declared: true }>> = {}): VerifyRun => ({
    declared: true,
    command: ["pnpm", "check"],
    ok: true,
    exitCode: 0,
    timedOut: false,
    durationMs: 6 * 60_000,
    tail: "All checks passed",
    ...over,
  });
  const NO_VERIFY: VerifyRun = { declared: false };

  /** A board whose machine answers `result` for the move from SHA_A to SHA_B, after round 1 reviewed SHA_A. */
  async function merged(
    result: BaseMergeCheckResult | (() => Promise<BaseMergeCheckResult>),
    pr: Partial<PrSnapshot> = {},
    before?: (b: ReturnType<typeof setup>) => void,
  ) {
    const asked: Array<Parameters<BaseMergeCheck>[0]> = [];
    const b = setup({
      baseMergeCheck: async (request) => {
        asked.push(request);
        return {
          machine: { id: "m-1", name: "engine" },
          result: typeof result === "function" ? await result() : result,
        };
      },
    });
    before?.(b);
    b.turnOn();
    b.setPr({ baseRef: "main" });
    await b.pass();
    expect(b.requests).toHaveLength(1);
    b.setPr({ headOid: SHA_B, baseRef: "main", ...pr });
    await b.pass();
    return { ...b, asked };
  }
  /** The project's checklist with one accepted check; its id. */
  const withCheck = ({ s, project }: ReturnType<typeof setup>) => {
    s.projects.setChecklist(project.id, {
      enabled: true,
      checks: [
        {
          label: "pnpm 11",
          program: "pnpm",
          args: ["--version"],
          expect: { exitCode: 0, minVersion: "11", stdoutMatches: null },
          fix: null,
          accepted: true,
        },
      ],
    });
    return s.projects.get(project.id).checklist!.checks[0]!.id;
  };
  const observed = (id: string, stdout: string) => ({
    id,
    found: true,
    exitCode: 0,
    timedOut: false,
    stdout,
    output: "",
  });
  /** No checks reported in the whole wait: a PR without CI. */
  const NO_CI: Partial<PrSnapshot> = { checks: "none" };
  const kept = (b: Awaited<ReturnType<typeof merged>>) => {
    expect(b.requests).toHaveLength(1);
    expect(b.runs()[0]).toMatchObject({ status: "succeeded", output: { basis: "carried", carriedFrom: SHA_A } });
    expect(prReviewOutput(b.runs()[0]!)?.headOid).toBe(SHA_B);
  };
  const fresh = (b: Awaited<ReturnType<typeof merged>>) => {
    expect(b.requests).toHaveLength(2);
    const prompt = b.requests[1]!.prompt;
    expect(prompt).toContain("This is review round 2 of 3");
    expect(prompt).toContain("## Why this head is reviewed again");
    expect(prompt).toContain("Round 1 reviewed this pull request at a1b2c3d");
    expect(prReviewOutput(b.runs()[0]!)).toMatchObject({ round: 2 });
    expect(prReviewOutput(b.runs()[0]!)?.basis).toBeUndefined();
    return prompt;
  };

  it("keeps the verdict with no agent when CI is green and the verify step passes on the merged branch", async () => {
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: verifyRun(),
    });
    kept(b);
    expect(b.asked).toMatchObject([
      { args: { pr: { number: 7, headRef: "feat/thing" }, before: SHA_A, after: SHA_B, base: "main", checks: [] } },
    ]);
    expect(b.notes().at(-1)).toBe(
      "Verdict on PR #7 kept after merging main (`a1b2c3d` to `b2c3d4e`): no conflicts, CI green, verify step passed (pnpm check, 6m) on the merged branch. No review round used.",
    );
    // The project's checklist shows where the verify step last ran, and how.
    expect(b.s.projects.get(b.project.id).checklist?.lastVerify).toMatchObject({
      machine: { machineId: "m-1", name: "engine" },
      branch: "feat/thing",
      pr: 7,
      run: { declared: true, ok: true, command: ["pnpm", "check"] },
    });
  });

  it("keeps it with CI alone, green", async () => {
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: NO_VERIFY,
    });
    kept(b);
    expect(b.notes().at(-1)).toContain(": no conflicts, CI green on the merged branch.");
  });

  it("keeps it with the verify step alone, passing on the merged branch, in a repository with no CI", async () => {
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: verifyRun() },
      NO_CI,
      (x) => x.setClockOffset(15 * 60_000),
    );
    kept(b);
    expect(b.notes().at(-1)).toContain(": no conflicts, verify step passed (pnpm check, 6m) on the merged branch.");
  });

  it("reviews afresh with only a checklist: it asks tools their versions, which proves nothing about the code", async () => {
    let id = "";
    const b = await merged(
      () =>
        Promise.resolve({
          headMove: CLEAN,
          verifyChanged: false,
          verifyChangedFile: null,
          checks: [observed(id, "11.2.0")],
          verify: NO_VERIFY,
        }),
      NO_CI,
      (x) => {
        x.setClockOffset(15 * 60_000);
        id = withCheck(x);
      },
    );
    expect(b.asked[0]!.args.checks).toEqual([{ id, program: "pnpm", args: ["--version"] }]);
    expect(fresh(b)).toContain("the project has neither CI nor a verify step");
  });

  it("reviews afresh with no CI, no verify step and no checklist", async () => {
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: NO_VERIFY },
      NO_CI,
      (x) => x.setClockOffset(15 * 60_000),
    );
    expect(fresh(b)).toContain("nothing proved the merged branch still builds");
  });

  it("reviews afresh when CI fails at the merged head, whatever the verify step says", async () => {
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: verifyRun() },
      { checks: "failing" },
    );
    expect(fresh(b)).toContain("CI fails at the merged head");
  });

  it("reviews afresh when the verify step fails on the merged branch, giving the reviewer its output", async () => {
    const tail = "src/a.ts(3,1): error TS2304: Cannot find name 'renamed'.";
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: verifyRun({ ok: false, exitCode: 1, tail }),
    });
    const prompt = fresh(b);
    expect(prompt).toContain("the verify step (`pnpm check`) exited 1 on the merged branch");
    expect(prompt).toContain("The end of what the verify step (`pnpm check`) printed on the merged branch");
    expect(prompt).toContain(tail);
    expect(b.s.projects.get(b.project.id).checklist?.lastVerify?.run).toMatchObject({ ok: false, exitCode: 1 });
  });

  it("reviews afresh when the PR changes the verify file: the step can't vouch for the PR that changes it", async () => {
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: true,
      verifyChangedFile: null,
      checks: null,
      verify: null,
    });
    const prompt = fresh(b);
    expect(prompt).toContain(
      `the PR changes the verify step (\`${verifyFilePath()}\`), so it can't vouch for itself. Review the whole pull request again`,
    );
    expect(b.s.projects.get(b.project.id).checklist?.lastVerify ?? null).toBeNull();
  });

  it("names the verify file as the PR spells it, and a script the step runs that the PR changes", async () => {
    const variant = verifyFilePath().toUpperCase();
    let b = await merged({
      headMove: CLEAN,
      verifyChanged: true,
      verifyChangedFile: variant,
      checks: null,
      verify: null,
    });
    expect(fresh(b)).toContain(`the PR changes the verify step (\`${variant}\`), so it can't vouch for itself`);

    // A link where the verify file's folder would be is the verify file too, as a disk reads through it.
    const folder = verifyFilePath().split("/")[0]!.toUpperCase();
    b = await merged({ headMove: CLEAN, verifyChanged: true, verifyChangedFile: folder, checks: null, verify: null });
    expect(fresh(b)).toContain(`the PR changes the verify step (\`${folder}\`)`);

    b = await merged({
      headMove: CLEAN,
      verifyChanged: true,
      verifyChangedFile: "scripts/verify.sh",
      checks: null,
      verify: null,
    });
    expect(fresh(b)).toContain(
      "the PR changes `scripts/verify.sh`, which the verify step runs, so it can't vouch for itself. Review the whole pull request again",
    );
    expect(b.s.projects.get(b.project.id).checklist?.lastVerify ?? null).toBeNull();
  });

  it("reviews afresh when the verify step timed out", async () => {
    const timedOut = verifyRun({ ok: false, exitCode: null, timedOut: true, durationMs: 20 * 60_000, tail: "…" });
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: timedOut,
    });
    expect(fresh(b)).toContain("timed out after 20m");
  });

  it("reviews afresh when the verify file isn't valid: the repo meant to have one", async () => {
    const invalid = verifyRun({ command: null, ok: false, exitCode: null, durationMs: 0, tail: "command Required" });
    const b = await merged({
      headMove: CLEAN,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: invalid,
    });
    const prompt = fresh(b);
    expect(prompt).toContain("the verify step isn't a valid verify file");
    expect(prompt).toContain("command Required");
  });

  it("reviews afresh when CI is green but a checklist check fails on the merged branch", async () => {
    let id = "";
    const b = await merged(
      () =>
        Promise.resolve({
          headMove: CLEAN,
          verifyChanged: false,
          verifyChangedFile: null,
          checks: [observed(id, "10.4.1")],
          verify: NO_VERIFY,
        }),
      {},
      (x) => {
        id = withCheck(x);
      },
    );
    const prompt = fresh(b);
    expect(prompt).toContain('the checklist check "pnpm 11" failed on the merged branch');
    expect(prompt).toContain("this project needs 11 or later");
  });

  it("leaves out a checklist check whose tool the machine that checked lacks: that says nothing of the merge", async () => {
    let id = "";
    const missing = (checkId: string) => ({ ...observed(checkId, ""), found: false, exitCode: null });
    const b = await merged(
      () =>
        Promise.resolve({
          headMove: CLEAN,
          verifyChanged: false,
          verifyChangedFile: null,
          checks: [missing(id)],
          verify: NO_VERIFY,
        }),
      {},
      (x) => {
        id = withCheck(x);
      },
    );
    kept(b);
    expect(b.notes().at(-1)).toContain(": no conflicts, CI green on the merged branch.");
  });

  it("reviews afresh when conflicts were resolved by hand in the merge, as a counted round", async () => {
    const resolved = { kind: "base_merge_resolved" as const, merges: [SHA_B], resolved: [SHA_B] };
    const b = await merged({
      headMove: resolved,
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: null,
    });
    expect(fresh(b)).toContain("merging `main` in needed conflicts resolved by hand");
    expect(b.s.projects.get(b.project.id).checklist).toBeNull();
  });

  it("reviews afresh, never stalls, when no machine can check the move", async () => {
    const b = await merged(() => Promise.reject(new Error("No machine can do this now: engine is offline.")));
    expect(fresh(b)).toContain("no machine could check how the branch moved since (No machine can do this now");
    expect(b.runs()[0]).toMatchObject({ status: "succeeded", needsAttention: false });
  });

  it("reviews a change of the PR's own as any round, with nothing about a base merge", async () => {
    const b = await merged({
      headMove: { kind: "changed", reason: "b2c3d4e is a commit of the PR's own" },
      verifyChanged: false,
      verifyChangedFile: null,
      checks: null,
      verify: null,
    });
    expect(b.requests).toHaveLength(2);
    expect(b.requests[1]!.prompt).not.toContain("## Why this head is reviewed again");
  });

  it("waits for CI that hasn't reported, without a run per pass, then keeps the verdict once it is green", async () => {
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: verifyRun() },
      { checks: "pending" },
    );
    expect(b.requests).toHaveLength(1);
    expect(b.runs()[0]).toMatchObject({ status: "skipped", needsAttention: false });
    expect(b.runs()[0]!.summary).toContain("Waiting for CI on PR #7 at b2c3d4e");
    await b.pass();
    await b.pass();
    expect(b.runs()).toHaveLength(2);
    b.setPr({ headOid: SHA_B, baseRef: "main", checks: "passing" });
    await b.pass();
    kept(b);
    // Each reviewer of the move asks, and Cortex's check shares the machine's one answer (baseMergeChecks.ts).
    expect(b.asked).toHaveLength(2);
  });

  it("judges a base merge no check reported on as its 10 minutes end, not at the next tick", async () => {
    vi.useFakeTimers();
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: verifyRun() },
      NO_CI,
    );
    expect(b.runs()[0]!.summary).toContain("Waiting for CI on PR #7 at b2c3d4e");
    b.engine.start();
    // The engine's clock is three minutes ahead of the board's, which saw the head just now.
    await vi.advanceTimersByTimeAsync(NO_CHECKS_WAIT_MS - 3 * 60_000 - 10);
    expect(b.runs()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20);
    kept(b);
  });

  it("puts a base merge that isn't kept to the user once every round is used", async () => {
    const b = await merged(
      { headMove: CLEAN, verifyChanged: false, verifyChangedFile: null, checks: null, verify: NO_VERIFY },
      NO_CI,
      (x) => {
        x.setClockOffset(15 * 60_000);
        x.prSettings({ rounds: 1 });
      },
    );
    expect(b.requests).toHaveLength(1);
    expect(b.runs()[0]).toMatchObject({ status: "skipped", needsAttention: true });
    expect(b.runs()[0]!.summary).toContain("the project has neither CI nor a verify step");
  });
});

describe("review PRs: several reviewers", () => {
  const CLAUDE = { provider: "claude-code" as const, model: "opus" };
  const CODEX = { provider: "codex" as const, model: "gpt-5.5" };
  const twoReviewers = (codexRounds: number | null = null) => ({
    reviewers: [
      { id: "claude", model: CLAUDE, rounds: null },
      { id: "codex", model: CODEX, rounds: codexRounds },
    ],
    reviewerCount: 2,
  });
  const reviewOf = (run: Parameters<typeof prReviewOutput>[0]) => prReviewOutput(run);
  /** What the merge gate says about the task's PR now, its checks long since passed. */
  const gateOn = ({ s, task }: ReturnType<typeof setup>, runs = s.sail.runsForTask(task.id)) => {
    const summary = s.tasks.summary(task.id);
    const link = summary.links.find(isPrLink)!;
    return notMergeable(s, summary, link, "main", runs, { now: Date.now() + 3_600_000, headSince: 0 });
  };
  /** The user signs off a request on the task's PR, given without its marker. */
  const signOff = ({ s, task }: ReturnType<typeof setup>, what: string) => {
    const linkId = s.tasks.summary(task.id).links.find(isPrLink)!.id;
    s.tasks.signOff(task.id, [{ linkId, request: `Needs a person: ${what}` }], "user");
  };
  const isCodex = (request: RunnerRequest) =>
    (request.options.modelChoice as { provider?: string } | undefined)?.provider === "codex";

  it("names the model the agent said it ran on in full, and the asked one when it didn't say", async () => {
    const { posts, setPr, pass, turnOn, runs, answerWith, setUsedModel } = setup();
    turnOn({ reviewers: [{ id: "claude", model: CLAUDE, rounds: null }] });
    answerWith(() => ({ summary: "ok", issues: [issue("major")] }));
    setUsedModel("claude-opus-5-5");
    setPr();
    await pass();
    const { body, comments } = posts[0]!.input;
    expect(body.split("\n")[0]).toBe(`${prReviewHeader()} · Claude Code · claude-opus-5-5`);
    expect(comments[0]!.body.startsWith(`${prReviewMarker()} · Claude Code · claude-opus-5-5 · major`)).toBe(true);
    expect(reviewOf(runs()[0]!)?.reviewer).toMatchObject({ provider: "claude-code", model: "claude-opus-5-5" });
  });

  it("runs each reviewer on its own model, posts a review named after it, and hands over once both are done", async () => {
    const { requests, posts, setPr, pass, turnOn, runs, notes, answerWith, engineSettings } = setup();
    // Room for both reviewers at once; with less, the second waits for the next pass.
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    answerWith((request) => ({ summary: "ok", issues: isCodex(request) ? [issue("major")] : [] }));
    setPr();
    await pass();
    expect(requests.map((r) => r.options.modelChoice)).toEqual(expect.arrayContaining([CLAUDE, CODEX]));
    expect(requests.every((r) => r.label?.includes("reviewer "))).toBe(true);
    // Each tells its reviewer it isn't the only one.
    expect(requests[0]!.prompt).toContain("You are one of 2 independent reviewers");
    const headers = posts.map((p) => p.input.body.split("\n")[0]);
    expect(headers).toEqual(
      expect.arrayContaining([`${prReviewHeader()} · Claude Code · opus`, `${prReviewHeader()} · Codex · gpt-5.5`]),
    );
    // A post GitHub fails on is looked for by its own header.
    expect(posts.every((p) => p.input.header === p.input.body.split("\n")[0])).toBe(true);
    const codexPost = posts.find((p) => p.input.body.includes("Codex"))!;
    expect(codexPost.input.comments[0]!.body.startsWith(`${prReviewMarker()} · Codex · gpt-5.5 · major`)).toBe(true);
    // Neither review run writes a note or flags on its own; the hand-off does, once.
    const reviews = runs().filter((r) => r.dedupeKey.startsWith("review:pr:"));
    expect(reviews).toHaveLength(2);
    expect(reviews.every((r) => !r.needsAttention)).toBe(true);
    expect(reviews.map((r) => reviewOf(r)?.reviewer?.slotId).sort((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual([
      "claude",
      "codex",
    ]);
    await pass();
    const handoff = runs().filter((r) => r.dedupeKey.startsWith("review:handoff:"));
    expect(handoff).toHaveLength(1);
    expect(handoff[0]!.summary).toBe("Handed over 2 reviews of PR #7 at a1b2c3d: 1 to fix");
    expect(handoff[0]!.output).toMatchObject({ reviewers: 2, finished: 2 });
    const note = notes().at(-1)!;
    expect(note).toContain("They reviewed independently and may disagree.");
    expect(note).toContain("Sail's 2 reviewers reviewed PR #7");
    expect(note).toContain("Claude Code · opus");
    expect(note).toContain("Codex · gpt-5.5");
    expect(notes().filter((n) => n.includes("reviewed PR #7"))).toHaveLength(1);
    // Nothing more at this head.
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("takes the hand-off's flag off once the user signs off what either reviewer asked", async () => {
    const env = setup();
    const { s, task, setPr, pass, turnOn, answerWith, engineSettings } = env;
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    const ask = (what: string) =>
      issue("blocking", { title: `Needs a person: ${what}`, file: undefined, line: undefined });
    answerWith((request) => ({ summary: "ok", issues: [ask(isCodex(request) ? "sign off B" : "sign off A")] }));
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    await pass();
    const flagged = () => s.tasks.summary(task.id).attention.some((r) => r.kind === "sail");
    expect(flagged()).toBe(true);
    expect(gateOn(env)).toBe("a reviewer asks for the user's sign-off: sign off A; sign off B");
    signOff(env, "sign off A");
    expect(flagged()).toBe(true);
    expect(gateOn(env)).toBe("a reviewer asks for the user's sign-off: sign off B");
    signOff(env, "sign off B");
    expect(flagged()).toBe(false);
    expect(gateOn(env)).toBeNull();
  });

  it("holds for one reviewer's finding when the other's request is signed off", async () => {
    const env = setup();
    const { s, task, setPr, pass, turnOn, answerWith, engineSettings } = env;
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    const ask = issue("blocking", { title: "Needs a person: sign off A", file: undefined, line: undefined });
    answerWith((request) => ({ summary: "ok", issues: [isCodex(request) ? issue("major") : ask] }));
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    await pass();
    s.tasks.update(task.id, { autoMerge: true }, "user", { byUser: true });
    expect(gateOn(env)).toBe("Review PRs found 1 point(s) at or above major");
  });

  it("waits for a reviewer with no round left while its request stands, and for the other alone once it is signed off", async () => {
    const env = setup();
    const { s, task, setPr, pass, turnOn, answerWith, engineSettings } = env;
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers(1));
    const ask = issue("blocking", { title: "Needs a person: sign off A", file: undefined, line: undefined });
    answerWith((request) => ({ summary: "ok", issues: isCodex(request) ? [ask] : [] }));
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    await pass();
    setPr({ baseRef: "main", headOid: SHA_B });
    const expected = () => {
      const summary = s.tasks.summary(task.id);
      return taskPrReviewsAtHead(s, summary, s.sail.runsForTask(task.id), summary.links.find(isPrLink)!).reviewers.map(
        (r) => r.slot.id,
      );
    };
    expect(expected()).toEqual(["claude", "codex"]);
    signOff(env, "sign off A");
    expect(expected()).toEqual(["claude"]);
    // The new head still isn't let through unreviewed.
    expect(gateOn(env)).toContain("hasn't reviewed PR #7 at its head yet");
    await pass();
    expect(gateOn(env)).toBeNull();
  });

  it.each([
    ["the last listed", ["claude", "codex"], null],
    ["the first listed, and the other passes on its last round", ["codex", "claude"], 2],
  ])(
    "lets a reviewer that stopped at the head for its request go once that is signed off: %s",
    async (_name, order, otherRounds) => {
      const env = setup();
      const { s, task, setPr, pass, turnOn, answerWith, engineSettings } = env;
      engineSettings({ maxConcurrent: 4 });
      const { reviewers } = twoReviewers(1);
      const slots = order.map((id) => reviewers.find((r) => r.id === id)!);
      turnOn({
        reviewers: slots.map((r) => (r.id === "claude" ? { ...r, rounds: otherRounds } : r)),
        reviewerCount: 2,
      });
      const ask = issue("blocking", { title: "Needs a person: sign off A", file: undefined, line: undefined });
      answerWith((request) => ({ summary: "ok", issues: isCodex(request) ? [ask] : [] }));
      setPr({ baseRef: "main" });
      s.tasks.move(task.id, { status: "review" }, "agent");
      await pass();
      await pass();
      // The last change is pushed before the sign-off, so the reviewer with no round left stops at it.
      setPr({ baseRef: "main", headOid: SHA_B });
      await pass();
      await pass();
      expect(gateOn(env)).toBe("Review PRs' Codex · gpt-5.5 stopped at PR #7's head: retry its run");
      signOff(env, "sign off A");
      expect(gateOn(env)).toBeNull();
    },
  );

  it("keeps a reviewer that failed at the head after its request is signed off", async () => {
    const env = setup();
    const { s, task, setPr, pass, turnOn, answerWith, engineSettings } = env;
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers(2));
    const ask = issue("blocking", { title: "Needs a person: sign off A", file: undefined, line: undefined });
    let fails = false;
    answerWith((request) => {
      if (isCodex(request) && fails) throw new Error("Authentication required");
      return { summary: "ok", issues: isCodex(request) ? [ask] : [] };
    });
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    await pass();
    fails = true;
    setPr({ baseRef: "main", headOid: SHA_B });
    await pass();
    await pass();
    signOff(env, "sign off A");
    expect(gateOn(env)).toBe("Review PRs' Codex · gpt-5.5 stopped at PR #7's head: retry its run");
  });

  it("still asks the user when the reviewer that stopped was the only one, its request signed off", async () => {
    const env = setup();
    const { s, task, setPr, pass, turnOn, answerWith } = env;
    turnOn({ reviewers: [twoReviewers(1).reviewers[1]!], reviewerCount: 1 });
    const ask = issue("blocking", { title: "Needs a person: sign off A", file: undefined, line: undefined });
    answerWith(() => ({ summary: "ok", issues: [ask] }));
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    setPr({ baseRef: "main", headOid: SHA_B });
    await pass();
    signOff(env, "sign off A");
    expect(gateOn(env)).toContain("hasn't reviewed PR #7 at its head yet");
  });

  it("drops a reviewer with its own one round after its first review, while the other carries on", async () => {
    const { requests, setPr, pass, turnOn, runs, answerWith, engineSettings } = setup();
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers(1));
    answerWith(() => ({ summary: "ok", issues: [issue("major")] }));
    setPr();
    await pass();
    expect(requests).toHaveLength(2);
    setPr({ headOid: SHA_B });
    await pass();
    expect(requests).toHaveLength(3);
    expect(requests[2]!.options.modelChoice).toEqual(CLAUDE);
    const latest = runs().find((r) => r.dedupeKey.startsWith("review:pr:") && reviewOf(r)?.headOid === SHA_B);
    expect(reviewOf(latest!)).toMatchObject({ round: 2, maxRounds: 3, reviewer: { slotId: "claude" } });
  });

  it("goes on with the other reviewer when one fails, and says so in the hand-off", async () => {
    const { requests, posts, setPr, pass, turnOn, runs, notes, answerWith, engineSettings } = setup();
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    answerWith((request) => {
      if (isCodex(request)) throw new Error("No provider can run a PR review on Codex here");
      return { summary: "ok", issues: [] };
    });
    setPr();
    await pass();
    expect(requests).toHaveLength(2);
    expect(posts).toHaveLength(1);
    const failed = runs().find((r) => r.status === "failed")!;
    expect(failed.error).toContain("No provider can run a PR review");
    await pass();
    const handoff = runs().find((r) => r.dedupeKey.startsWith("review:handoff:"))!;
    expect(handoff.summary).toBe(
      "Handed over 1 of 2 reviews of PR #7 at a1b2c3d: nothing to fix; Codex · gpt-5.5 failed: No provider can run a PR review on Codex here",
    );
    expect(handoff.output).toMatchObject({ reviewers: 2, finished: 1 });
    const note = notes().at(-1)!;
    expect(note).toContain("1 of Sail's 2 reviewers reviewed PR #7 at `a1b2c3d`: nothing to fix.");
    expect(note).not.toContain("may disagree");
    expect(note).toContain(
      "- Codex · gpt-5.5: no review at this commit, its run failed: No provider can run a PR review on Codex here",
    );
    // The failed reviewer isn't tried again at this head until its run is retried.
    await pass();
    expect(requests).toHaveLength(2);
  });

  it("says who failed when the reviews that finished give up", async () => {
    const { setPr, pass, turnOn, runs, answerWith, engineSettings } = setup();
    engineSettings({ maxConcurrent: 4 });
    turnOn({ ...twoReviewers(), rounds: 1 });
    answerWith((request) => {
      if (isCodex(request)) throw new Error("Authentication required");
      return { summary: "ok", issues: [issue("major")] };
    });
    setPr();
    await pass();
    await pass();
    const handoff = runs().find((r) => r.dedupeKey.startsWith("review:handoff:"))!;
    expect(handoff.summary).toBe(
      "Sail gave up on PR #7 after 1 of 2 reviews: no reviewer has a round left and 1 point is still open; Codex · gpt-5.5 failed: Authentication required",
    );
    expect(handoff.needsAttention).toBe(true);
  });

  it("says a reviewer stopped when it has no round left for a change", async () => {
    const { setPr, pass, turnOn, runs, notes, answerWith, engineSettings } = setup();
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers(1));
    // Codex's open question keeps it expected at the next head, where it has no round left.
    answerWith((request) => ({
      summary: "ok",
      issues: isCodex(request) ? [issue("major", { title: "Needs a person: sign-off" })] : [],
    }));
    setPr();
    await pass();
    await pass();
    setPr({ headOid: SHA_B });
    await pass();
    await pass();
    const handoff = runs().find((r) => r.dedupeKey.startsWith("review:handoff:") && r.dedupeKey.includes(SHA_B))!;
    expect(handoff.summary).toContain("Handed over 1 of 2 reviews of PR #7 at b2c3d4e: nothing to fix");
    expect(handoff.summary).toContain(
      "; Codex · gpt-5.5 stopped: PR #7 changed after Review PRs' last round (round 1, at a1b2c3d)",
    );
    expect(notes().at(-1)).toContain("- Codex · gpt-5.5: no review at this commit, its run stopped: PR #7 changed");
  });

  it("starts Fix PRs once, after both reviewers finish, with both reviews labelled", async () => {
    const { requests, setPr, pass, turnOn, answerWith, engineSettings, s, project, task } = setup();
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    s.sail.setScope("project", project.id, SAIL_FIX_PRS, { mode: "on", config: { runner: "headless" } });
    answerWith((request) =>
      request.operation === "prReview"
        ? { summary: "ok", issues: [issue("major", { title: isCodex(request) ? "Codex point" : "Claude point" })] }
        : { summary: "fixed" },
    );
    setPr();
    await pass();
    await pass();
    await pass();
    // One attempt, given both reviews: its key names them both.
    const fixes = s.sail.runsForTask(task.id).filter((r) => r.automation === SAIL_FIX_PRS);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.dedupeKey).toMatch(/:review@101,102$/);
    expect(requests.filter((r) => r.operation === "prReview")).toHaveLength(2);
  });

  it("holds the merge until every reviewer has reviewed the head and found nothing", async () => {
    const h = setup();
    const { setPr, pass, turnOn, answerWith, engineSettings, s, task, runs } = h;
    engineSettings({ maxConcurrent: 1 });
    turnOn(twoReviewers());
    answerWith(() => ({ summary: "ok", issues: [] }));
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    // One reviewer done, the other still to come.
    await pass();
    expect(runs().filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(gateOn(h)).toBe("Review PRs hasn't reviewed PR #7 at its head yet (waiting on Codex · gpt-5.5)");
    await pass();
    expect(gateOn(h)).toBeNull();
  });

  it("names a stopped reviewer in the merge gate by what it ran on, else its slot", async () => {
    const h = setup();
    const { setPr, pass, turnOn, answerWith, engineSettings, s, task } = h;
    engineSettings({ maxConcurrent: 4 });
    turnOn(twoReviewers());
    answerWith((request) => {
      if (isCodex(request)) throw new Error("Authentication required");
      return { summary: "ok", issues: [] };
    });
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    await pass();
    await pass();
    expect(gateOn(h)).toBe("Review PRs' Codex · gpt-5.5 stopped at PR #7's head: retry its run");
    // A run that stopped before recording a model doesn't borrow the one its slot is set to.
    const unrecorded = s.sail.runsForTask(task.id).map((r) => (r.status === "failed" ? { ...r, model: null } : r));
    expect(gateOn(h, unrecorded)).toBe("Review PRs' reviewer codex stopped at PR #7's head: retry its run");
  });

  it("names a pending reviewer by the model it is set to, and by its slot when that is a tier or inherit", () => {
    const h = setup();
    const { setPr, turnOn, s, task } = h;
    turnOn({
      reviewers: [
        { id: "codex", model: CODEX, rounds: null },
        { id: "deep", model: { tier: "deep" }, rounds: null },
        { id: "same", model: "inherit", rounds: null },
      ],
      reviewerCount: 3,
    });
    setPr({ baseRef: "main" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    expect(gateOn(h)).toBe(
      "Review PRs hasn't reviewed PR #7 at its head yet (waiting on Codex · gpt-5.5, reviewer deep, reviewer same)",
    );
  });

  /**
   * The case a retry is for: Claude's review is in, Codex's run failed and the reviews were handed over without it.
   * `codex.fails` is what its next runs do.
   */
  const handedOverWithoutCodex = async (issues: { claude?: PrReviewIssue[]; codex?: PrReviewIssue[] } = {}) => {
    const h = setup();
    const codex = { fails: true };
    h.engineSettings({ maxConcurrent: 4 });
    h.turnOn(twoReviewers());
    h.answerWith((request) => {
      if (request.operation !== "prReview") return { summary: "fixed" };
      if (isCodex(request) && codex.fails) throw new Error("Authentication required");
      return { summary: "ok", issues: (isCodex(request) ? issues.codex : issues.claude) ?? [] };
    });
    h.setPr({ baseRef: "main" });
    h.s.tasks.move(h.task.id, { status: "review" }, "agent");
    /** A pass a moment after the last one, so its runs finish later than the last one's did. */
    const nextPass = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await h.pass();
    };
    await h.pass();
    const failed = h.runs().find((r) => r.status === "failed")!;
    expect(failed).toMatchObject({ needsAttention: true });
    const handoffs = () => h.runs().filter((r) => r.dedupeKey.startsWith("review:handoff:"));
    expect(handoffs()).toHaveLength(0);
    await nextPass();
    expect(handoffs().map((r) => r.status)).toEqual(["succeeded"]);
    const handoverNotes = () => h.notes().filter((n) => n.includes("reviewed PR #7"));
    expect(handoverNotes()).toHaveLength(1);
    /** What the board says needs the user on the task: its card's flag, and the Needs you list's failed runs. */
    const flagged = () => ({
      card: h.s.tasks.summary(h.task.id).attention.flatMap((a) => (a.kind === "sail" ? [a.message] : [])),
      needsYou: h.s.sail.overview().needsYou.flatMap((n) => (n.kind === "failed_run" ? [n.run.id] : [])),
    });
    return { ...h, h, codex, failed, nextPass, handoffs, handoverNotes, flagged };
  };

  it("keeps a failed reviewer's flag once the reviews are handed over, until it is retried, dismissed or the task moves", async () => {
    const stands = (failed: { id: string; error: string | null }) => ({ card: [failed.error], needsYou: [failed.id] });
    const gone = { card: [], needsYou: [] };
    const retried = await handedOverWithoutCodex();
    expect(retried.flagged()).toEqual(stands(retried.failed));
    retried.s.sail.retry(retried.failed.id, "user");
    expect(retried.flagged()).toEqual(gone);

    const dismissed = await handedOverWithoutCodex();
    dismissed.s.sail.dismiss(dismissed.failed.id, "user");
    expect(dismissed.flagged()).toEqual(gone);

    const moved = await handedOverWithoutCodex();
    moved.s.tasks.move(moved.task.id, { status: "in_progress" }, "user");
    expect(moved.flagged()).toEqual(gone);
  });

  it("clears a failed reviewer's flag once a review of a new head succeeds", async () => {
    const t = await handedOverWithoutCodex();
    t.codex.fails = false;
    t.setPr({ baseRef: "main", headOid: SHA_B });
    await t.nextPass();
    expect(t.flagged()).toEqual({ card: [], needsYou: [] });
    // The failure at the old head is history: only the new head is reviewed.
    expect(() => t.s.sail.retry(t.failed.id, "user")).toThrow("history");
  });

  it("keeps the other reviewer's later success from clearing a failed reviewer's flag", async () => {
    const { setPr, turnOn, answerWith, engineSettings, pass, s, task } = setup();
    // One at a time, so Codex, first here, has failed before Claude starts.
    engineSettings({ maxConcurrent: 1 });
    turnOn({ ...twoReviewers(), reviewers: [...twoReviewers().reviewers].reverse() });
    answerWith((request) => {
      if (isCodex(request)) throw new Error("Authentication required");
      return { summary: "ok", issues: [] };
    });
    setPr();
    await pass();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pass();
    expect(s.sail.runsForTask(task.id).map((r) => r.status)).toEqual(["succeeded", "failed"]);
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({ kind: "sail", message: "Authentication required" }),
    );
  });

  it("retries a failed reviewer after the hand-off, hands over again once it has reviewed, and opens the merge", async () => {
    const t = await handedOverWithoutCodex();
    expect(gateOn(t.h)).toContain("stopped at PR #7's head");
    t.codex.fails = false;
    t.s.sail.retry(t.failed.id, "user");
    expect(gateOn(t.h)).toBe("Review PRs hasn't reviewed PR #7 at its head yet (waiting on Codex · gpt-5.5)");
    await t.nextPass();
    // Only Codex ran again, under the key the retry freed; nothing is handed over while it runs.
    expect(t.requests).toHaveLength(3);
    expect(isCodex(t.requests[2]!)).toBe(true);
    expect(t.runs().find((r) => r.dedupeKey === t.failed.dedupeKey)).toMatchObject({ status: "succeeded" });
    await t.nextPass();
    expect(t.handoffs().map((r) => r.summary)).toEqual([
      "Handed over 2 reviews of PR #7 at a1b2c3d: nothing to fix",
      expect.stringContaining("Handed over 1 of 2 reviews"),
    ]);
    expect(t.handoverNotes()).toHaveLength(2);
    expect(t.flagged()).toEqual({ card: [], needsYou: [] });
    expect(gateOn(t.h)).toBeNull();
    // Nothing more at this head.
    await t.nextPass();
    expect(t.requests).toHaveLength(3);
    expect(t.handoffs()).toHaveLength(2);
  });

  it("flags a retried reviewer that fails again, without a second hand-off, and lets it be retried again", async () => {
    const t = await handedOverWithoutCodex();
    t.s.sail.retry(t.failed.id, "user");
    await t.nextPass();
    await t.nextPass();
    expect(t.requests).toHaveLength(3);
    expect(t.handoffs()).toHaveLength(1);
    expect(t.handoverNotes()).toHaveLength(1);
    const again = t.runs().find((r) => r.dedupeKey === t.failed.dedupeKey)!;
    expect(again).toMatchObject({ status: "failed", needsAttention: true });
    expect(again.id).not.toBe(t.failed.id);
    expect(t.flagged()).toEqual({ card: ["Authentication required"], needsYou: [again.id] });
    expect(gateOn(t.h)).toContain("stopped at PR #7's head");
    expect(isRetried(t.s.sail.retry(again.id, "user").dedupeKey)).toBe(true);
  });

  it("hands back a review a board restart cut short, unless the PR was reviewed at another head since", () => {
    const { s, task, linkId } = setup();
    const start = (slot: string, head: string) => {
      const run = s.sail.record({
        automation: SAIL_REVIEW_PRS,
        candidate: {
          dedupeKey: prReviewDedupeKey(linkId(), head, slot),
          summary: `review as ${slot}`,
          taskId: task.id,
        },
        dryRun: false,
      })!;
      return s.sail.start(run.id);
    };
    /** Codex's review at `head`, cut short by a restart after Claude's at `claudeHead` finished. */
    const cutShort = (head: string, claudeHead: string) => {
      const codex = start("codex", head);
      s.sail.finish(start("claude", claudeHead).id, { summary: "reviewed" });
      s.sail.recover();
      const run = s.sail.runsForTask(task.id).find((r) => r.id === codex.id)!;
      return { status: run.status, flagged: run.needsAttention, handedBack: isRetried(run.dedupeKey) };
    };
    expect(cutShort(SHA_A, SHA_A)).toEqual({ status: "failed", flagged: false, handedBack: true });
    expect(cutShort(SHA_B, SHA_C)).toEqual({ status: "failed", flagged: true, handedBack: false });
  });

  it("holds Fix PRs for a retried review, then gives it both reviews", async () => {
    const t = await handedOverWithoutCodex({ claude: [issue("major")], codex: [issue("major")] });
    const fixes = () => t.s.sail.runsForTask(t.task.id).filter((r) => r.automation === SAIL_FIX_PRS);
    t.codex.fails = false;
    t.s.sail.retry(t.failed.id, "user");
    // Switched on only now, so the lone review's points are still open when the retry is asked for.
    t.s.sail.setScope("project", t.project.id, SAIL_FIX_PRS, { mode: "on", config: { runner: "headless" } });
    let release = () => {};
    t.holdRunner(new Promise((resolve) => (release = resolve)));
    await t.engine.pass();
    await t.engine.pass();
    expect(t.runs().find((r) => r.dedupeKey === t.failed.dedupeKey)).toMatchObject({ status: "running" });
    expect(fixes()).toHaveLength(0);
    release();
    t.holdRunner(null);
    await t.engine.idle();
    await t.nextPass();
    await t.nextPass();
    expect(fixes()).toHaveLength(1);
    expect(fixes()[0]!.dedupeKey).toMatch(/:review@101,102$/);
    expect(t.handoffs()).toHaveLength(2);
  });

  it("tells the task's thread what the reviews add up to, and whether Fix PRs is on them", () => {
    const review = (label: string, over = {}) => ({
      kind: "pr_review" as const,
      linkId: "l",
      prUrl: "u",
      headOid: SHA_A,
      round: 1,
      maxRounds: 3,
      reviewUrl: `https://github.com/acme/app/pull/7#${label}`,
      reviewId: 1,
      counts: { blocking: 0, major: 1, minor: 0, nit: 0 },
      fyi: 0,
      threshold: "major" as const,
      actionable: 1,
      handoff: "fix" as const,
      reviewer: { slotId: label, provider: "codex", model: label },
      ...over,
    });
    const combined = {
      handoff: "fix" as const,
      actionable: 2,
      needsPerson: [],
      reviews: [review("a"), review("b")],
      toFix: [review("a"), review("b")],
      key: "review@1,2",
    };
    const at = (id: string, stop: ReviewerAtHead["stop"] = null): ReviewerAtHead => ({
      slot: { id, model: "inherit", rounds: 3 },
      state: stop ? "stopped" : "done",
      review: stop ? null : review(id),
      rounds: { used: 1, maxRounds: 3 },
      stop,
    });
    const input = { number: 7, headOid: SHA_A, reviewers: [at("a"), at("b")], combined };
    expect(reviewThreadMessage({ ...input, fixPrs: null })).toContain(": 2 independent reviewers finished reviewing");
    expect(reviewThreadMessage({ ...input, fixPrs: "own" })).toContain("leave those points to it");
    expect(reviewThreadMessage({ ...input, fixPrs: null })).toContain("may disagree");
    expect(reviewThreadMessage({ ...input, fixPrs: null })).toContain(
      "Codex · a: https://github.com/acme/app/pull/7#a",
    );
    // Only the ones that finished count, and the message names the one that didn't.
    const stop = { failed: true, reviewer: { provider: "codex", model: "b" }, reason: "Authentication required" };
    const partial = reviewThreadMessage({
      ...input,
      reviewers: [at("a"), at("b", stop)],
      combined: { ...combined, reviews: [review("a")], toFix: [review("a")] },
      fixPrs: null,
    });
    expect(partial).toContain(": 1 of 2 independent reviewers finished reviewing PR #7");
    expect(partial).toContain("- Codex · b: no review, its run failed: Authentication required.");
    expect(partial).not.toContain("may disagree");
    // One that stopped for the user: its run's words are for them, not for an agent.
    const held = reviewThreadMessage({
      ...input,
      reviewers: [at("a"), at("b", { ...stop, failed: false, reason: "Review and merge it yourself" })],
      combined: { ...combined, reviews: [review("a")], toFix: [review("a")] },
      fixPrs: null,
    });
    expect(held).toContain("- Codex · b: no review, its run stopped for the user to decide.");
    expect(held).not.toContain("merge it yourself");
    // Fix PRs nudges that thread itself: one message is enough.
    expect(reviewThreadMessage({ ...input, fixPrs: "thread" })).toBeNull();
    expect(reviewThreadMessage({ ...input, fixPrs: null, combined: { ...combined, handoff: "clean" } })).toBeNull();
    expect(
      reviewThreadMessage({
        ...input,
        fixPrs: null,
        combined: { ...combined, handoff: "needs_person", needsPerson: ["Needs a person: sign-off"] },
      }),
    ).toContain("isn't yours to settle");
  });
});

describe("review PRs: telling the task's thread", () => {
  const nudges = (requests: RunnerRequest[], operation: RunnerRequest["operation"]) =>
    requests.filter((r) => r.kind === "nudge" && r.operation === operation);
  const handoffs = (runs: ReturnType<ReturnType<typeof setup>["runs"]>) =>
    runs.filter((r) => r.dedupeKey.startsWith("review:handoff:"));
  const fixOn = (s: ReturnType<typeof setup>["s"], projectId: string) =>
    s.sail.setScope("project", projectId, SAIL_FIX_PRS, { mode: "on" });

  it("tells a lone reviewer's task thread to fix or decline its points, once", async () => {
    const { requests, setPr, pass, turnOn, runs, setIssues, withThread } = setup();
    withThread(true);
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    await pass();
    const sent = nudges(requests, "prReview");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.prompt).toContain("Sail's reviewer finished reviewing PR #7");
    expect(sent[0]!.prompt).toContain("deal with every point at or above its threshold");
    expect(sent[0]!.prompt).toContain("pullrequestreview-101");
    expect(handoffs(runs())).toHaveLength(1);
    expect(handoffs(runs())[0]).toMatchObject({ status: "succeeded" });
    expect(handoffs(runs())[0]!.summary).toContain("told the task's T3 thread");
    await pass();
    expect(nudges(requests, "prReview")).toHaveLength(1);
  });

  it("keeps a lone reviewer's gave-up flag once its hand-off has told the thread", async () => {
    const { s, task, setPr, pass, turnOn, runs, setIssues, withThread, prSettings } = setup();
    prSettings({ rounds: 1 });
    withThread(true);
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pass();
    expect(handoffs(runs()).map((r) => [r.status, r.needsAttention])).toEqual([["succeeded", false]]);
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({ kind: "sail", message: expect.stringContaining("gave up") }),
    );
  });

  it("tells the thread nothing when Tell the task's thread is off, the task has no thread, or the review is clean", async () => {
    const off = setup();
    off.withThread(true);
    off.setIssues([issue("major")]);
    off.turnOn({ tellTaskThread: false });
    off.setPr();
    await off.pass();
    await off.pass();
    expect(nudges(off.requests, "prReview")).toHaveLength(0);
    expect(handoffs(off.runs())).toHaveLength(0);

    const clean = setup();
    clean.withThread(true);
    clean.turnOn();
    clean.setPr();
    await clean.pass();
    await clean.pass();
    expect(nudges(clean.requests, "prReview")).toHaveLength(0);
    expect(handoffs(clean.runs())).toHaveLength(0);
  });

  it("says Fix PRs takes the points when it fixes them in a run of its own, and Fix PRs keeps to that", async () => {
    const { requests, setPr, pass, turnOn, runs, setIssues, withThread, threadIs, whenNudged, s, project } = setup();
    fixOn(s, project.id);
    withThread(true);
    // The hand-off's message wakes the thread: Fix PRs mustn't then nudge it with the points it was told to leave.
    whenNudged((request) => {
      if (request.operation === "prReview") threadIs(false);
    });
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    await pass();
    const sent = nudges(requests, "prReview");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.prompt).toContain("Fix PRs takes their points in a run of its own");
    expect(handoffs(runs())[0]!.output).toMatchObject({ fixPrs: "own" });
    await pass();
    const fixes = requests.filter((r) => r.operation === "prFix");
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.kind).not.toBe("nudge");
  });

  it("sends no second message once Fix PRs has nudged the live thread and it settles at the same head", async () => {
    const { requests, setPr, pass, turnOn, runs, setIssues, withThread, threadIs, s, project } = setup();
    fixOn(s, project.id);
    withThread(false);
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    await pass();
    await pass();
    // Fix PRs handed the review to the live thread; the hand-off left it to that.
    expect(nudges(requests, "prFix")).toHaveLength(1);
    expect(nudges(requests, "prReview")).toHaveLength(0);
    expect(handoffs(runs())).toHaveLength(1);
    expect(handoffs(runs())[0]!.summary).toContain("Fix PRs tells the task's T3 thread itself");
    // The agent declined every point and its turn ended; the head didn't move.
    threadIs(true);
    await pass();
    await pass();
    expect(nudges(requests, "prReview")).toHaveLength(0);
    expect(handoffs(runs())).toHaveLength(1);
  });

  it("still hands over when the thread can't be reached, and says why", async () => {
    const { requests, setPr, pass, turnOn, runs, setIssues, withThread, failNudge } = setup();
    withThread(true);
    failNudge(new Error("T3 Code isn't running"));
    setIssues([issue("major")]);
    turnOn();
    setPr();
    await pass();
    await pass();
    expect(nudges(requests, "prReview")).toHaveLength(1);
    const [handoff] = handoffs(runs());
    expect(handoff).toMatchObject({ status: "succeeded" });
    expect(handoff!.summary).toContain("couldn't tell the task's T3 thread (T3 Code isn't running)");
    expect(handoff!.needsAttention).toBeFalsy();
  });
});
