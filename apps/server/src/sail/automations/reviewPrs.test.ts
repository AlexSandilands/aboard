import {
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  BRAND,
  currentPrReview,
  isUnapproved,
  isRetried,
  prReviewHeader,
  prReviewMarker,
  prReviewOutput,
  type SailEngineSettings,
  type PrReviewIssue,
  type BaseMergeCheckResult,
  type PrSnapshot,
  type VerifyRun,
  verifyFilePath,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StaleBaseError,
  StaleReviewError,
  type PostReviewInput,
  type PrBase,
  type ReviewThreadDetail,
} from "../../integrations/git/gitHost.ts";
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
import { reviewPrompt, reviewPrs } from "./reviewPrs.ts";
import { fixPrs } from "./fixPrs.ts";
import { asOwner } from "../../test/signIn.ts";
import { ownersTask } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";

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

  it("fences the task's text so its own code blocks can't close the fence", () => {
    const prompt = reviewPrompt(input({ description: "Run:\n```sh\npnpm check\n```", planContext: null, phases: [] }));
    expect(prompt).toContain("````markdown\nRun:\n```sh\npnpm check\n```\n````");
  });
});

describe("review PRs: helpers", () => {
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
});
