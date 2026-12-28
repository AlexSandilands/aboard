import {
  attachmentToken,
  BOARD_REVIEWER,
  MACHINE_IMAGE_PREFIX,
  type ModelChoice,
  type ReviewImage,
  type T3ThreadSnapshot,
} from "@repo/contracts";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import type { HeadlessReview } from "./agents/headlessReview.ts";
import {
  AGENT_REVIEW_GRACE_MS,
  createReviewFallbacks,
  REVIEW_GRACE_MS,
  type MachineReviewJob,
} from "./reviewFallbacks.ts";

// Rounds are stamped with the real clock a few ms after setup reads it, so step well past the grace period.
const PAST_GRACE = REVIEW_GRACE_MS + 60_000;
const PAST_AGENT_GRACE = AGENT_REVIEW_GRACE_MS + 60_000;

const snapshot = (status: T3ThreadSnapshot["status"]): T3ThreadSnapshot => ({ title: "Thread", status });

function setup(
  opts: {
    headless?: boolean;
    thread?: T3ThreadSnapshot["status"];
    /** A thread the user opened on the finished task, linked after the implementing one. */
    followUp?: T3ThreadSnapshot["status"];
    review?: () => Promise<HeadlessReview>;
    /** Leaves the task as an agent made it: not approved by the owner yet. */
    unapproved?: boolean;
    imagesMaxBytes?: number;
  } = {},
) {
  // Cortex decides when a round is nudged, reviewed or stalled; the board review runs on the machine with the task
  // (ADR 0042), so the task is on one and `jobs` is what Cortex sends it.
  const h = createTestHarness();
  const s = h.services;
  s.settings.update({
    autoReview: true,
    headlessReviewEnabled: opts.headless ?? false,
    providers: [{ id: "claude-code", enabled: true }],
  });
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Export",
    plan: { phases: [{ title: "a", steps: [{ title: "b" }] }] },
  });
  const machine = s.fleet.add({ instanceId: "engine-1", name: "engine", routes: [{ kind: "socket", deviceId: "d" }] });
  createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
  const approve = () => asOwner(() => s.approvals.approve(task.id, s.tasks.summary(task.id).gate?.version ?? ""));
  if (!opts.unapproved) approve();
  if (opts.thread) {
    const link = s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th-1" } }, "agent");
    s.links.setSnapshot(link.id, snapshot(opts.thread));
  }
  if (opts.followUp) {
    const link = s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th-ask" } }, "user", {
      role: "followup",
    });
    s.links.setSnapshot(link.id, snapshot(opts.followUp));
  }
  let clock = Date.now();
  const sent: Array<{ text: string; commandId: string; threadId: string }> = [];
  const jobs: Array<MachineReviewJob & { machineId: string; round: { id: string; images: ReviewImage[] } }> = [];
  const t3 = {
    sendToThread: (link: { ref: { threadId: string } }, text: string, commandId: string) => {
      sent.push({ text, commandId, threadId: link.ref.threadId });
      return Promise.resolve();
    },
  };
  const fallbacks = createReviewFallbacks({
    services: () => s,
    t3,
    now: () => clock,
    log: { warn: () => {} },
    ...(opts.imagesMaxBytes ? { imagesMaxBytes: opts.imagesMaxBytes } : {}),
    reviewOn: (machineId, _task, job, round) => {
      jobs.push({ machineId, ...job, round });
      return opts.review ? opts.review() : Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1 });
    },
  });
  const advance = (ms: number) => (clock += ms);
  const round = () => s.reviews.list(task.id).at(-1);
  return { h, s, task, machine, fallbacks, sent, jobs, advance, round, approve };
}

describe("review fallbacks", () => {
  it("gives an agent's round a longer grace, from the task's last activity, then marks it stalled", async () => {
    const { s, task, fallbacks, advance, round } = setup();
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    s.tasks.move(task.id, { status: "review" }, "agent");
    advance(PAST_GRACE);
    await fallbacks.tick();
    expect(round()?.status).toBe("pending");
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(round()).toMatchObject({ status: "stalled", error: "No agent ran the review" });
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("review_stalled");
  });

  it("leaves a round alone once its task turns manual: no nudge, no board review", async () => {
    const { s, task, fallbacks, advance, round, sent, jobs } = setup({ headless: true, thread: "done" });
    s.tasks.move(task.id, { status: "review" }, "user");
    s.tasks.update(task.id, { manual: true }, "user");
    await fallbacks.tick();
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(sent).toEqual([]);
    expect(jobs).toEqual([]);
    expect(round()).toMatchObject({ status: "failed", error: "The task became a manual task" });
    expect(s.tasks.summary(task.id).attention).toEqual([]);
  });

  it("keeps a round waiting while its task isn't approved: no nudge, no board review", async () => {
    const { s, task, fallbacks, advance, round, sent, jobs, approve } = setup({ headless: true, unapproved: true });
    s.tasks.move(task.id, { status: "review" }, "user");
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect([sent, jobs, round()?.status]).toEqual([[], [], "pending"]);
    approve();
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs).toHaveLength(1);
  });

  it("starts no board review on a machine that Cortex's update holds back, and does once it is let go", async () => {
    const { s, task, fallbacks, advance, round, jobs } = setup({ headless: true });
    const held = vi.spyOn(s.fleet, "heldForUpdate").mockReturnValue(true);
    s.tasks.move(task.id, { status: "review" }, "user");
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(jobs).toHaveLength(0);
    expect(round()?.status).toBe("pending");
    held.mockReturnValue(false);
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs).toHaveLength(1);
  });

  it("nudges the T3 thread at once when the user moved the card, then reviews headless if it stays quiet", async () => {
    const { s, task, machine, fallbacks, advance, round, sent, jobs } = setup({
      headless: true,
      thread: "done",
      review: () =>
        Promise.resolve({
          summary: "One bug",
          findings: [{ severity: "blocking", title: "Crash" }],
          costUsd: 0.25,
          headSha: "a1b2c3d4e5f6",
        }),
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Local review is on for this task: round 1 is open");
    expect(sent[0]!.commandId).toBe(`review-${round()!.id}-nudge`);
    expect(round()?.nudgedAt).not.toBeNull();

    await fallbacks.tick();
    expect(sent).toHaveLength(1);

    advance(PAST_GRACE);
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs).toHaveLength(1);
    // The machine picks the folder (the thread's worktree there) and its own CLI: fleet/runner/reviewOperation.ts.
    expect(jobs[0]).toMatchObject({ machineId: machine.id, model: null });
    expect(jobs[0]!.prompt).toContain("#1 Export [Review]");
    expect(round()).toMatchObject({
      status: "submitted",
      reviewer: BOARD_REVIEWER,
      summary: "One bug (board review, $0.25)",
      headSha: "a1b2c3d4e5f6",
    });
    // Findings nobody is looping on go to the thread's agent.
    expect(sent.at(-1)?.text).toContain("found blocking or major issues");
    expect(sent.at(-1)?.commandId).toBe(`review-${round()!.id}-fix`);
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("review_unattended");
  });

  /** The board's headless review of a task finds only a nit; returns the "open the PR" messages sent. */
  const cleanBoardReview = async (linkPr: boolean) => {
    const { s, task, fallbacks, advance, round, sent } = setup({
      headless: true,
      thread: "done",
      review: () => Promise.resolve({ summary: "Fine", findings: [{ severity: "nit", title: "x" }], costUsd: null }),
    });
    if (linkPr) s.links.add(task.id, { value: "https://github.com/acme/app/pull/3" }, "agent");
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    advance(PAST_GRACE);
    await fallbacks.tick();
    await fallbacks.idle();
    expect(round()?.status).toBe("submitted");
    return sent.filter((m) => m.commandId.endsWith("-done"));
  };

  it("tells the thread to open the PR after a clean board review, unless it has one", async () => {
    const done = await cleanBoardReview(false);
    expect(done).toHaveLength(1);
    expect(done[0]!.text).toContain("came back clean");
    expect(done[0]!.text).toContain("open the pull request now");
    expect(await cleanBoardReview(true)).toEqual([]);
  });

  it("runs the board's review on the chosen model: a typed one, or a tier's Claude Code model", async () => {
    const run = async (
      reviewModel: Parameters<ReturnType<typeof setup>["s"]["settings"]["update"]>[0],
      taskModel?: ModelChoice,
    ) => {
      const { s, task, fallbacks, advance, jobs } = setup({ headless: true });
      if (taskModel) s.tasks.update(task.id, { reviewModel: taskModel }, "user");
      s.settings.update({
        ...reviewModel,
        modelTiers: {
          light: { description: null, t3: null, cli: { "claude-code": "haiku" }, cliEffort: { "claude-code": "low" } },
        },
      });
      s.tasks.move(task.id, { status: "review" }, "user");
      await fallbacks.tick();
      advance(PAST_GRACE);
      await fallbacks.tick();
      await fallbacks.idle();
      return [jobs[0]?.model, jobs[0]?.effort];
    };
    const board = (choice: ModelChoice) => ({ operationModels: { boardReviewer: choice } });
    // A typed model carries only its own effort; a tier's Claude Code model carries the tier's.
    expect(await run(board({ provider: "claude-code", model: "sonnet" }))).toEqual(["sonnet", null]);
    expect(await run(board({ tier: "light" }))).toEqual(["haiku", "low"]);
    expect(await run(board({ tier: "deep" }))).toEqual([null, null]);
    // The task's own choice wins over the board's.
    expect(await run(board({ provider: "claude-code", model: "sonnet" }), { tier: "light" })).toEqual(["haiku", "low"]);
  });

  it("runs the board's review on Codex when Codex is the provider that can", async () => {
    const { s, task, fallbacks, advance, jobs } = setup({ headless: true });
    s.settings.update({
      providers: [{ id: "codex", enabled: true, cliPath: "/opt/codex" }],
      operationModels: { boardReviewer: { provider: "codex", model: "gpt-5.5" } },
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    advance(PAST_GRACE);
    await fallbacks.tick();
    await fallbacks.idle();
    // Its own path to the CLI is the machine's to use (fleet/runner/reviewOperation.ts).
    expect(jobs[0]).toMatchObject({ provider: "codex", model: "gpt-5.5" });
  });

  it("keeps ticking after a pass with nothing to do", async () => {
    const { s, task, fallbacks, advance, round } = setup();
    await fallbacks.tick();
    await fallbacks.tick();
    s.tasks.move(task.id, { status: "review" }, "agent");
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(round()?.status).toBe("stalled");
  });

  it("drops the board's review when an agent's reviewer submitted while it ran", async () => {
    const late = { submit: () => {} };
    const { s, task, fallbacks, round } = setup({
      headless: true,
      review: () => {
        late.submit();
        return Promise.resolve({ summary: "Board", findings: [{ severity: "blocking", title: "x" }], costUsd: null });
      },
    });
    late.submit = () => s.reviews.submit(task.id, { findings: [] }, "agent (reviewer)");
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    await fallbacks.idle();
    expect(round()).toMatchObject({ status: "submitted", reviewer: "agent (reviewer)", error: null });
    expect(s.tasks.summary(task.id).review?.state).toBe("clean");
  });

  it("treats a round the board opened after the fixes like an agent's: waits, nudges the thread, then reviews headless", async () => {
    const { s, task, fallbacks, advance, round, sent, jobs } = setup({ headless: true, thread: "done" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    expect(round()).toMatchObject({ round: 2, status: "pending", openedBy: "board" });

    // Not a round the user asked for: the agent gets its grace before the thread is nudged.
    await fallbacks.tick();
    expect(sent).toEqual([]);
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("round 2 is open");
    expect(sent[0]!.commandId).toBe(`review-${round()!.id}-nudge`);

    advance(PAST_GRACE);
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs).toHaveLength(1);
    expect(round()).toMatchObject({ round: 2, status: "submitted", reviewer: BOARD_REVIEWER });
  });

  it("marks a round the board opened stalled when nothing can run it", async () => {
    const { s, task, fallbacks, advance, round } = setup();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.submit(task.id, { findings: [{ severity: "major", title: "x" }] }, "reviewer");
    s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
    advance(PAST_AGENT_GRACE);
    await fallbacks.tick();
    expect(round()).toMatchObject({ round: 2, status: "stalled", error: "No agent ran the review" });
  });

  it("nudges the thread that did the work, and isn't held back by a busy follow-up", async () => {
    const { s, task, fallbacks, sent } = setup({ thread: "done", followUp: "working" });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    expect(sent.map((m) => m.threadId)).toEqual(["th-1"]);
  });

  it("doesn't nudge a follow-up when it is the only thread: the round stalls", async () => {
    const { s, task, fallbacks, advance, sent, round } = setup({ followUp: "idle" });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    advance(PAST_GRACE);
    await fallbacks.tick();
    expect(sent).toEqual([]);
    expect(round()?.status).toBe("stalled");
  });

  it("waits while the T3 thread is busy", async () => {
    const { s, task, fallbacks, advance, round, sent } = setup({ thread: "working" });
    s.tasks.move(task.id, { status: "review" }, "user");
    advance(REVIEW_GRACE_MS * 3);
    await fallbacks.tick();
    expect(sent).toEqual([]);
    expect(round()?.status).toBe("pending");
  });

  // The screenshots are in Cortex's data dir, which the machine's reviewer can't open (reviewFallbacks.ts).
  it("sends the machine's reviewer the task's images, named as the machine will, never Cortex's folder", async () => {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const reviewed = async (images: string[], imagesMaxBytes?: number) => {
      const { s, task, fallbacks, advance, jobs } = setup({
        headless: true,
        ...(imagesMaxBytes ? { imagesMaxBytes } : {}),
      });
      for (const filename of images) s.attachments.upload({ taskId: task.id, filename, mime: "image/png", bytes });
      s.tasks.move(task.id, { status: "review" }, "user");
      advance(PAST_GRACE);
      await fallbacks.tick();
      return { job: jobs[0]!, own: s.attachments.forTask(task.id) };
    };
    const { job, own } = await reviewed(["menu.png"]);
    const [image] = own;
    expect(job).not.toHaveProperty("addDirs");
    expect(job.prompt).not.toContain(dirname(image!.path));
    expect(job.prompt).toContain(`${MACHINE_IMAGE_PREFIX}${image!.id}`);
    expect(job.prompt).toContain("Open each one (with the Read tool");
    expect(job.round.images).toEqual([
      { id: image!.id, filename: "menu.png", mime: "image/png", data: Buffer.from(bytes).toString("base64") },
    ]);

    const none = (await reviewed([])).job;
    expect(none.round.images).toEqual([]);
    expect(none.prompt).not.toContain("Open each one (with the Read tool");
  });

  it("leaves out the images past what a review on a machine may carry, and says so", async () => {
    const { s, task, fallbacks, advance, jobs } = setup({ headless: true, imagesMaxBytes: 10 });
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    s.attachments.upload({ taskId: task.id, filename: "first.png", mime: "image/png", bytes });
    s.attachments.upload({ taskId: task.id, filename: "second.png", mime: "image/png", bytes });
    s.tasks.move(task.id, { status: "review" }, "user");
    advance(PAST_GRACE);
    await fallbacks.tick();
    const [first, second] = s.attachments.forTask(task.id);
    const [job] = jobs;
    expect(job!.round.images.map((i) => i.filename)).toEqual(["first.png"]);
    expect(job!.prompt).toContain(`${MACHINE_IMAGE_PREFIX}${first!.id}`);
    expect(job!.prompt).not.toContain(`${MACHINE_IMAGE_PREFIX}${second!.id}`);
    expect(job!.prompt).toContain("too large to send to the machine it runs on: second.png");
  });

  // What update_step(images) stores: an attachment of the task, named by a token in the step's notes.
  it("sends the machine's reviewer the screenshots attached to a step's notes", async () => {
    const { s, task, fallbacks, advance, jobs } = setup({ headless: true });
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
    const [shot] = s.attachments.uploadFiles(task.id, [{ filename: "after.png", mime: "image/png", bytes }]);
    const step = s.tasks.detail(task.id).phases[0]!.steps[0]!;
    s.plans.updateStep(step.id, { status: "done", appendNotes: attachmentToken(shot!.id, "after.png") }, "agent");
    s.tasks.move(task.id, { status: "review" }, "user");
    advance(PAST_GRACE);
    await fallbacks.tick();
    const [job] = jobs;
    expect(job!.machineId).toBe(s.tasks.summary(task.id).hold?.machineId);
    expect(job!.round.images).toEqual([
      { id: shot!.id, filename: "after.png", mime: "image/png", data: Buffer.from(bytes).toString("base64") },
    ]);
    expect(job!.prompt).toContain(`${MACHINE_IMAGE_PREFIX}${shot!.id}`);
  });

  it("sends a review cut short by a restart again under the same round, so the machine runs it once", async () => {
    let finish!: (review: HeadlessReview) => void;
    const { s, task, fallbacks, round, jobs } = setup({
      headless: true,
      review: () => new Promise((resolve) => (finish = resolve)),
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    expect(round()?.status).toBe("running");
    // Cortex restarts: the round goes back in the queue and is sent again.
    const again = createReviewFallbacks({
      services: () => s,
      t3: { sendToThread: () => Promise.resolve() },
      log: { warn: () => {} },
      reviewOn: (machineId, _task, job, sent) => {
        jobs.push({ machineId, ...job, round: sent });
        return Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1 });
      },
    });
    again.start();
    again.stop();
    await again.tick();
    await again.idle();
    expect(jobs.map((j) => j.round.id)).toEqual([round()!.id, round()!.id]);
    expect(round()?.status).toBe("submitted");
    // The first send ends too, with the review the machine ran once: the round has its submission, so it is dropped.
    finish({ summary: "Clean", findings: [], costUsd: 0.1 });
    await fallbacks.idle();
    expect(s.reviews.list(task.id)).toHaveLength(1);
    // A round with a submission is never sent again.
    await again.tick();
    await again.idle();
    expect(jobs).toHaveLength(2);
  });

  it("starts a new round, not the machine's old review, when the target changed before a restart", async () => {
    const { s, task, fallbacks, advance, round, jobs } = setup({ headless: true });
    s.tasks.move(task.id, { status: "review" }, "user");
    const old = round()!;
    s.reviews.setRoundStatus(old.id, "running", { actor: BOARD_REVIEWER });
    asOwner(() => s.tasks.update(task.id, { targetBranch: "develop" }, "user", { byUser: true }));
    fallbacks.start();
    fallbacks.stop();
    await fallbacks.tick();
    expect(round()).toMatchObject({ round: old.round + 1, status: "pending", targetBranch: "develop" });
    expect(jobs).toEqual([]);
    advance(60 * 60_000);
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs.map((j) => j.round.id)).toEqual([round()!.id]);
    expect(round()!.id).not.toBe(old.id);
    expect(jobs[0]!.prompt).toContain("origin/develop");
    expect(round()).toMatchObject({ status: "submitted", targetBranch: "develop" });
  });

  it("sends an agent's round a restart cut short at once, while the machine may still be reviewing it", async () => {
    // A busy implementing thread and an agent's round would each hold an ordinary round back for a while.
    const { s, task, fallbacks, round, jobs } = setup({ headless: true, thread: "working" });
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.setRoundStatus(round()!.id, "running", { actor: BOARD_REVIEWER });
    fallbacks.start();
    fallbacks.stop();
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs.map((j) => j.round.id)).toEqual([round()!.id]);
    expect(round()?.status).toBe("submitted");
  });

  it("drops a board review the previous machine finished after the task moved to another", async () => {
    let finish!: (review: HeadlessReview) => void;
    const { s, task, fallbacks, round, jobs, machine } = setup({
      headless: true,
      review: () => new Promise((resolve) => (finish = resolve)),
    });
    const other = s.fleet.add({ instanceId: "laptop-1", name: "laptop", routes: [{ kind: "socket", deviceId: "e" }] });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    expect(jobs.map((j) => j.machineId)).toEqual([machine.id]);
    // Reassigned while engine reviews: what engine reviewed is no longer the task's work.
    s.holds.place(task.id, other.id, "user", { from: machine.id });
    finish({ summary: "Clean on engine", findings: [], costUsd: null });
    await fallbacks.idle();
    expect(round()).toMatchObject({ status: "pending", summary: null });
    // The next pass reviews it on the machine that holds it now.
    await fallbacks.tick();
    finish({ summary: "Clean on laptop", findings: [], costUsd: null });
    await fallbacks.idle();
    expect(jobs.map((j) => j.machineId)).toEqual([machine.id, other.id]);
    expect(round()).toMatchObject({ status: "submitted", summary: "Clean on laptop" });
  });

  it("puts a review back in the queue that the previous machine gave up when the task moved", async () => {
    let fail!: (error: Error) => void;
    const { s, task, fallbacks, round, machine } = setup({
      headless: true,
      review: () => new Promise((_resolve, reject) => (fail = reject)),
    });
    const other = s.fleet.add({ instanceId: "laptop-1", name: "laptop", routes: [{ kind: "socket", deviceId: "e" }] });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    // Reassigned: the previous machine is told to stop the review, which then fails there.
    s.holds.place(task.id, other.id, "user", { from: machine.id });
    fail(new Error("It was cancelled on engine"));
    await fallbacks.idle();
    expect(round()).toMatchObject({ status: "pending", error: "The task moved to another machine mid-review" });
  });

  it("keeps a review whose send caught the task's fence up with the machine's", async () => {
    const { s, task, fallbacks, round } = setup({
      headless: true,
      review: () => {
        // As the dispatch does when the machine refuses below a higher count (a restore): same hold, raised count.
        const fence = s.holds.fence(task.id);
        s.holds.catchUp(task.id, fence + 15, fence);
        return Promise.resolve({ summary: "Clean", findings: [], costUsd: null });
      },
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    await fallbacks.idle();
    expect([round()?.status, round()?.error, round()?.summary]).toEqual(["submitted", null, "Clean"]);
  });

  it("fails a review its task's stop ended, and doesn't send it again", async () => {
    let fail!: (error: Error) => void;
    const { s, task, fallbacks, round, jobs } = setup({
      headless: true,
      review: () => new Promise((_resolve, reject) => (fail = reject)),
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    // Same machine, stopped: reviewOnMachine answers this rather than the review.
    s.holds.stopped(task.id);
    fail(new Error("#1 was stopped"));
    await fallbacks.idle();
    expect(round()).toMatchObject({ status: "failed", error: "#1 was stopped", summary: null });
    await fallbacks.tick();
    await fallbacks.idle();
    expect(jobs).toHaveLength(1);
  });

  it("drops a finished review whose task moved, or was stopped, while its usage was recorded", async () => {
    for (const change of ["move", "stop"] as const) {
      const { s, task, fallbacks, round } = setup({
        headless: true,
        review: () => Promise.resolve({ summary: "Clean", findings: [], costUsd: 1 }),
      });
      const other = s.fleet.add({
        instanceId: "laptop-1",
        name: "laptop",
        routes: [{ kind: "socket", deviceId: "e" }],
      });
      const record = s.usage.recordRun.bind(s.usage);
      vi.spyOn(s.usage, "recordRun").mockImplementation(async (run) => {
        const from = s.holds.get(task.id)!.machineId;
        if (change === "move") s.holds.place(task.id, other.id, "user", { from });
        else s.holds.stopped(task.id);
        return record(run);
      });
      s.tasks.move(task.id, { status: "review" }, "user");
      await fallbacks.tick();
      await fallbacks.idle();
      expect([change, round()?.status, round()?.summary]).toEqual([
        change,
        change === "move" ? "pending" : "failed",
        null,
      ]);
    }
  });

  it("records why a headless review failed", async () => {
    const { s, task, fallbacks, round } = setup({
      headless: true,
      review: () => Promise.reject(new Error("Claude Code CLI (claude) not found on PATH")),
    });
    s.tasks.move(task.id, { status: "review" }, "user");
    await fallbacks.tick();
    await fallbacks.idle();
    expect(round()).toMatchObject({ status: "failed", error: "Claude Code CLI (claude) not found on PATH" });
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("review_failed");
  });

  it("leaves rounds alone once the task left Review", async () => {
    const { s, task, fallbacks, advance, round } = setup();
    s.tasks.move(task.id, { status: "review" }, "user");
    s.tasks.move(task.id, { status: "in_progress" }, "user");
    advance(PAST_GRACE);
    await fallbacks.tick();
    expect(round()?.status).toBe("pending");
  });

  it("puts a review interrupted by a restart back in the queue", () => {
    const { s, task, fallbacks, round } = setup();
    s.tasks.move(task.id, { status: "review" }, "agent");
    s.reviews.setRoundStatus(round()!.id, "running", { actor: BOARD_REVIEWER });
    fallbacks.start();
    fallbacks.stop();
    expect(round()).toMatchObject({ status: "pending", error: "The board restarted mid-review" });
  });
});
