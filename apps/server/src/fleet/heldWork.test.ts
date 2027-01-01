import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewJobId } from "@repo/contracts";
import { createReviewFallbacks, machineWorktreeOf } from "../integrations/reviewFallbacks.ts";
import { reviewOnMachine } from "./cortex/reviewOnMachine.ts";
import type { RunHeadless } from "../integrations/agents/headlessReview.ts";

type HeadlessRequest = Parameters<RunHeadless>[0];
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { removeFolder } from "../test/removeFolder.ts";
import { asOwner } from "../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT, PROCESS_WAIT, SERVER_WAIT } from "../test/timeouts.ts";

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

// The machine runs git in the worktree before and after each review.
describe("review rounds of a Cortex task on a machine", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("are nudged in the machine's thread, then reviewed by the machine's reviewer in the task's worktree there", async () => {
    const asked: HeadlessRequest[] = [];
    /** What the reviewer could open of the images it was told of, while it ran. */
    const seen: Buffer[] = [];
    const findings = [{ severity: "major" as const, title: "Unchecked input", file: "src/a.ts", line: 3 }];
    const pair = await createBoardAndRunner({
      boardRole: "cortex",
      runner: {
        runHeadless: (request) => {
          asked.push(request);
          for (const dir of request.addDirs ?? []) {
            for (const file of readdirSync(dir)) {
              // Named in the prompt by its path on this machine.
              if (request.prompt.includes(join(dir, file))) seen.push(readFileSync(join(dir, file)));
            }
          }
          return Promise.resolve({ summary: "One problem", findings, costUsd: 0.2, usage: [] });
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    board.services.settings.update({
      autoReview: true,
      headlessReviewEnabled: true,
      providers: [{ id: "claude-code", enabled: true }],
    });
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // Its session ran in a worktree on the machine, which Cortex has the link of and the machine no copy.
    const worktree = mkdtempSync(join(tmpdir(), "cortex-review-"));
    stops.push(() => removeFolder(worktree));
    const engine = { id: runner.instanceId, name: "engine" };
    const session = {
      harness: "claude-code" as const,
      sessionId: "6f1c7f2e-2d8f-4f0b-9a57-0c7f0e5b1d2a",
      cwd: worktree,
    };
    board.services.links.add(task.id, { agentSession: { ...session, machine: engine } }, "claude");
    board.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env-engine", threadId: "thread-1", machine: engine } },
      "claude",
    );
    // A screenshot pasted into the task, which Cortex keeps and the machine has no copy of.
    const shot = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    board.services.attachments.upload({ taskId: task.id, filename: "menu.png", mime: "image/png", bytes: shot });
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    board.services.plans.updateStep(task.phases[0]!.steps[0]!.id, { status: "done" }, "claude");
    board.services.tasks.move(task.id, { status: "review" }, "claude");
    expect(board.services.reviews.list(task.id)).toMatchObject([{ round: 1, status: "pending" }]);

    const nudged: Array<{ machine: string | undefined; text: string }> = [];
    const watchdog = createReviewFallbacks({
      services: () => board.services,
      // As Cortex's own: a thread on a machine is messaged through it (remoteT3).
      t3: {
        sendToThread: (link, text) => {
          nudged.push({ machine: link.ref.machine?.name, text });
          return Promise.resolve();
        },
      },
      reviewOn: reviewOnMachine(board.integrations.remoteWork),
      graceMs: 0,
      agentGraceMs: 0,
      log: { warn: () => {} },
    });
    await watchdog.tick();
    expect(nudged).toMatchObject([{ machine: "engine", text: expect.stringContaining("review round 1") }]);
    expect(asked).toEqual([]);

    await watchdog.tick();
    await watchdog.idle();
    expect(asked).toMatchObject([{ cwd: worktree, provider: "claude-code" }]);
    expect(asked[0]!.prompt).toContain("Ship it");
    // The image came with the review, in a folder the reviewer may read, which is gone once it finished.
    expect(asked[0]!.prompt).toContain("Open each one (with the Read tool");
    expect(seen).toEqual([Buffer.from(shot)]);
    expect(asked[0]!.addDirs).toHaveLength(1);
    expect(existsSync(asked[0]!.addDirs![0]!)).toBe(false);
    const [round] = board.services.reviews.list(task.id);
    expect(round).toMatchObject({ status: "submitted", reviewer: "board reviewer" });
    expect(round!.findings).toMatchObject([{ severity: "major", title: "Unchecked input", status: "open" }]);
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");
  });
});

describe("a board review sent to a machine again", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("joins the review the machine is running for that round, which runs once", async () => {
    let calls = 0;
    let finish!: () => void;
    const pair = await createBoardAndRunner({
      boardRole: "cortex",
      runner: {
        runHeadless: async () => {
          calls++;
          await new Promise<void>((resolve) => (finish = resolve));
          return { summary: "Clean", findings: [], costUsd: 0.1, usage: [] };
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const worktree = mkdtempSync(join(tmpdir(), "cortex-review-"));
    stops.push(() => removeFolder(worktree));
    const sessionId = "6f1c7f2e-2d8f-4f0b-9a57-0c7f0e5b1d2a";
    const engine = { id: runner.instanceId, name: "engine" };
    board.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId, cwd: worktree, machine: engine } },
      "claude",
    );
    const review = reviewOnMachine(board.integrations.remoteWork);
    const job = { provider: "claude-code" as const, model: null, effort: null, prompt: "Review it" };
    const held = board.services.tasks.summary(task.id);
    const first = review(machine.id, held, job, { id: "round-1", images: [] });
    await vi.waitFor(() => expect(calls).toBe(1), PROCESS_WAIT);
    const started = vi.spyOn(runner.integrations.runnerHost.work, "start");
    // Cortex restarted and sends the same round again: the machine is still running it.
    const second = review(machine.id, held, job, { id: "round-1", images: [] });
    await vi.waitFor(() => expect(started).toHaveBeenCalled(), SERVER_WAIT);
    finish();
    expect(await second).toMatchObject({ summary: "Clean" });
    expect(calls).toBe(1);
    // The first send's read of the job may end either way: what matters is that one review ran.
    await first.catch(() => null);
    expect(calls).toBe(1);
  });

  it("reviews a round again once its review there finished: a round reopened isn't answered with an old outcome", async () => {
    let calls = 0;
    const pair = await createBoardAndRunner({
      boardRole: "cortex",
      runner: {
        runHeadless: async () => {
          calls++;
          return { summary: `Review ${calls}`, findings: [], costUsd: 0.1, usage: [] };
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const worktree = mkdtempSync(join(tmpdir(), "cortex-review-"));
    stops.push(() => removeFolder(worktree));
    const engine = { id: runner.instanceId, name: "engine" };
    board.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: "6f1c7f2e-2d8f-4f0b-9a57-0c7f0e5b1d2a",
          cwd: worktree,
          machine: engine,
        },
      },
      "claude",
    );
    // The job as Cortex sends it; the machine keeps the finished one, as when Cortex lost its outcome.
    const request = {
      id: `operation-${reviewJobId("round-1")}`,
      kind: "operation",
      target: { scope: "project", projectId: project.id },
      operation: "review.task",
      args: {
        carried: await board.integrations.remoteWork.carried(task.id, machine.id),
        provider: "claude-code",
        model: null,
        effort: null,
        prompt: "Review it",
      },
      timeoutMs: 60_000,
    };
    const { work } = runner.integrations.runnerHost;
    const ended = async () =>
      vi.waitFor(async () => {
        const state = await work.read(request.id, 0, 0);
        expect(state.state).toBe("done");
        return state;
      }, PROCESS_WAIT);
    await work.start(request);
    expect((await ended()).result).toMatchObject({ summary: "Review 1" });
    await work.start(request);
    expect((await ended()).result).toMatchObject({ summary: "Review 2" });
    expect(calls).toBe(2);
  });
});

describe("where a machine's reviewer works", async () => {
  it("is the folder of the task's newest session that ran on this machine, not one the board linked", () => {
    const session = (cwd: string, machine?: string) => ({
      kind: "agent_session" as const,
      ref: {
        harness: "claude-code" as const,
        sessionId: "s",
        cwd,
        ...(machine ? { machine: { id: machine, name: machine } } : {}),
      },
    });
    const links = [
      session("/w/old", "here"),
      session("/w/new", "here"),
      session("/w/gone", "here"),
      session("/home/me/app"),
      session("/w/other", "elsewhere"),
    ];
    const task = { links } as unknown as Parameters<typeof machineWorktreeOf>[0];
    // Every path exists but the worktree that was cleaned up.
    expect(machineWorktreeOf(task, "here", (path) => path !== "/w/gone")).toBe("/w/new");
    expect(machineWorktreeOf(task, "nobody", () => true)).toBeNull();
  });
});
