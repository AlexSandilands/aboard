import { BOARD_REVIEWER, type ReviewImage, type T3ThreadSnapshot } from "@repo/contracts";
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
