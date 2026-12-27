import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createGitFixture, git as gitIn } from "../test/gitRepo.ts";
import { removeFolder } from "../test/removeFolder.ts";
import { asOwner } from "../test/signIn.ts";
import type { HeadlessJob } from "../integrations/agents/headlessReview.ts";
import { reviewOnMachine } from "./cortex/reviewOnMachine.ts";

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  // Newest first: a pair of servers lets go of the folders made before it.
  for (const stop of stops.splice(0).toReversed()) await stop();
});

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

describe("a board review of a task on a machine", () => {
  it("ends its reviewer when the task is stopped", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-stop-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let active = false;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    stops.push(() => finish());
    // The reviewer's CLI as a fake: it runs until it is done or its signal ends it, as the real one's process does.
    const runHeadless = async (job: HeadlessJob) => {
      active = true;
      try {
        await new Promise<void>((resolve, reject) => {
          void finished.then(resolve);
          job.signal?.addEventListener("abort", () => reject(new Error("ended")), { once: true });
        });
        return { summary: "Clean", findings: [], costUsd: 0.1, usage: [] };
      } finally {
        active = false;
      }
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    const review = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    );
    review.catch(() => {});
    await vi.waitFor(() => expect(active).toBe(true));
    expect(runner.integrations.runnerHost.jobs.runningFor(task.id)).toBe(true);
    // An agent at work there, though it is no run of the machine's.
    expect(runner.integrations.runnerHost.machineInFlight().agents).toBe(1);
    const stopped = await board.integrations.stopTask(task.id, "requested");
    expect(stopped.stopped).toEqual(["a review"]);
    // Ended, not left to run on in the task's worktree once the job is given up on.
    expect(active).toBe(false);
  });

  it("says which commit it read, unless the worktree held something uncommitted or moved meanwhile", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-head-"));
    stops.push(() => removeFolder(folder));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
    const commit = (name: string) => {
      writeFileSync(join(folder, name), name);
      git("add", ".");
      git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", name);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    const head = commit("a.txt");
    let during = (): void => {};
    const runHeadless = () => {
      during();
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: null });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const session = { harness: "claude-code" as const, sessionId: randomUUID(), cwd: folder };
    s.links.add(
      task.id,
      { agentSession: { ...session, machine: { id: runner.instanceId, name: "engine" } } },
      "claude",
    );
    const review = (id: string) =>
      reviewOnMachine(board.integrations.remoteWork)(
        machine.id,
        s.tasks.summary(task.id),
        { provider: "claude-code", model: null, effort: null, prompt: "Review" },
        { id, images: [] },
      );
    expect((await review("round1")).headSha).toBe(head);
    during = () => void commit("b.txt");
    expect((await review("round2")).headSha).toBeNull();
    during = () => {};
    writeFileSync(join(folder, "a.txt"), "edited");
    expect((await review("round3")).headSha).toBeNull();
  });

  it("reviews from the top of the checkout when the task's session was started in a folder below it", async () => {
    const fx = createGitFixture();
    stops.push(() => fx.cleanup());
    const worktree = join(fx.worktrees, "wt");
    gitIn(fx.checkout, "worktree", "add", "--quiet", worktree, "feature");
    const seen: string[] = [];
    const runHeadless = (job: HeadlessJob) => {
      seen.push(job.cwd);
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: null });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const onMachine = { machineId: machine.id, folder: fx.checkout };
    const project = asOwner(() => s.projects.create({ title: "App", onMachine }));
    for (const top of [worktree, fx.checkout]) {
      const below = join(top, "apps", "web");
      mkdirSync(below, { recursive: true });
      for (const cwd of [below, top]) {
        const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
        await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
        const ran = { id: runner.instanceId, name: "engine" };
        const session = { harness: "claude-code" as const, sessionId: randomUUID(), cwd, machine: ran };
        s.links.add(task.id, { agentSession: session }, "claude");
        await reviewOnMachine(board.integrations.remoteWork)(
          machine.id,
          s.tasks.summary(task.id),
          { provider: "claude-code", model: null, effort: null, prompt: "Review" },
          { id: `round-${task.id}`, images: [] },
        );
        expect(realpathSync(seen.at(-1)!)).toBe(realpathSync(top));
      }
    }
    expect(seen).toHaveLength(4);
  });

  it("answers no review of a task stopped after its machine finished reviewing it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-stop-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let stop = (): void => {};
    // The reviewer finishes as the stop is made: nothing is left on the machine for the stop to end.
    const runHeadless = () => {
      stop();
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1, usage: [] });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    stop = () => void s.holds.stopped(task.id);
    const review = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    );
    await expect(review).rejects.toThrow(/was stopped/);
  });

  it("never starts when the task was stopped while it was on its way to the machine", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-stop-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let started = 0;
    const runHeadless = () => {
      started++;
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1, usage: [] });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine, net } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // Its agent's session there, whose folder the reviewer reads.
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    // The review's job is held on its way, and comes after the stop.
    let open!: () => void;
    const late = new Promise<void>((resolve) => (open = resolve));
    const held = { at: false };
    net.arriving = async (path) => {
      if (path === "/fleet/jobs" && !held.at) {
        held.at = true;
        await late;
      }
    };
    const review = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    );
    const outcome = review.then(
      () => "reviewed",
      (error: unknown) => String(error),
    );
    await vi.waitFor(() => expect(held.at).toBe(true));
    await board.integrations.stopTask(task.id, "requested");
    open();
    expect(await outcome).not.toBe("reviewed");
    expect(started).toBe(0);
  });

  it("isn't sent to a machine the task was taken back from while the board read what that machine refuses", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-take-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let started = 0;
    const runHeadless = () => {
      started++;
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1, usage: [] });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine, net } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    // The board's first read of what the machine refuses is held; the task is taken back meanwhile.
    let open!: () => void;
    const late = new Promise<void>((resolve) => (open = resolve));
    const held = { at: false };
    net.arriving = async (path) => {
      if (path === "/fleet/fences" && !held.at) {
        held.at = true;
        await late;
      }
    };
    const outcome = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    ).then(
      () => "reviewed",
      (error: unknown) => String(error),
    );
    await vi.waitFor(() => expect(held.at).toBe(true));
    await asOwner(() => board.integrations.fleetSync.pullBack(task.id, {}, "user"));
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).toEqual([]));
    open();
    expect(await outcome).not.toBe("reviewed");
    expect(started).toBe(0);
  });

  it("isn't sent again once the task was stopped while its machine couldn't be reached", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-stop-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let started = 0;
    const runHeadless = () => {
      started++;
      return Promise.resolve({ summary: "Clean", findings: [], costUsd: 0.1, usage: [] });
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine, net } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // Its agent's session there, whose folder the reviewer reads.
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    // Away as it is sent: it is tried again until the machine answers.
    const sent = () => net.sent.filter((r) => r.path === "/fleet/jobs").length;
    await pair.link(false);
    const outcome = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    ).then(
      () => "reviewed",
      (error: unknown) => String(error),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Cortex's stop makes no further try of it, the machine away or not.
    await board.integrations.stopTask(task.id, "requested").catch(() => null);
    await pair.link(true);
    expect(await outcome).not.toBe("reviewed");
    expect(started).toBe(0);
    expect(sent()).toBe(0);
  });
});
