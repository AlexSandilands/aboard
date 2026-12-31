import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewJobId, SAIL_REVIEW_PRS, SAIL_START_PLANNED } from "@repo/contracts";
import { createReviewFallbacks, machineWorktreeOf } from "../integrations/reviewFallbacks.ts";
import { InterpreterMissingError } from "../integrations/scriptRunner.ts";
import { createRemoteWork } from "./cortex/remoteWork.ts";
import { liveAgent } from "../sail/liveAgent.ts";
import { copiedProject } from "./shared/repositoryOf.ts";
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

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner(options);
  stops.push(pair.stop);
  const { board, machine } = pair;
  board.services.settings.update({
    autoReview: true,
    headlessReviewEnabled: true,
    providers: [{ id: "claude-code", enabled: true }],
  });
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({ title: "App", repository: remote });
  // The user chooses the project's folder on the machine first (ADR 0019).
  await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
  await board.integrations.fleet.check(machine.id);
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    }),
  );
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  return { ...pair, project, task };
}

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

describe("what the board shows of work on a machine", async () => {
  const SESSION = "11111111-2222-4333-8444-555555555555";

  it("takes a session's status and title from the machine it ran on, and doesn't read them itself", async () => {
    const { board, runner, machine, task } = await setup();
    const there = board.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: SESSION,
          cwd: "/data/worktrees/app/1-abcd",
          machine: { id: runner.instanceId, name: "engine" },
        },
        label: "Implementing",
      },
      "claude",
    );
    const read = vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [{ sessionId: SESSION, snapshot: { status: "busy", inApp: false, title: "Fixing the parser" } }],
      threads: [],
    });
    // The machine keeps no copy to send them with (ADR 0042): the board asks it, after each read of its log.
    const askThere = () => board.integrations.fleetSync.handBackFinished(machine.id);
    await askThere();

    const link = () => board.services.tasks.summary(task.id).links.find((l) => l.id === there.id);
    expect(link()).toMatchObject({ snapshot: { status: "busy", title: "Fixing the parser" } });
    // Cortex reads no session itself, and leaves what the machine said.
    await expect(board.integrations.refreshLink(there.id)).rejects.toThrow("needs a runner");
    expect(link()).toMatchObject({ snapshot: { status: "busy" } });

    read.mockResolvedValue({
      sessions: [
        { sessionId: SESSION, snapshot: { status: "finished", inApp: false, endedAt: "2026-01-05T11:00:00.000Z" } },
      ],
      threads: [],
    });
    await askThere();
    expect(link()).toMatchObject({ snapshot: { status: "finished" } });
  });

  it("orders a thread's word by when it was asked for: an answer asked before a run ended is from before it", async () => {
    const { board, runner, machine, task } = await setup();
    const thread = board.services.links.add(
      task.id,
      {
        t3Thread: {
          environmentId: "env-engine",
          threadId: "older",
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "sail",
    );
    const run = board.services.sail.start(
      board.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: {
          dedupeKey: `start:${task.id}`,
          summary: "Start planned",
          taskId: task.id,
          projectId: task.projectId,
        },
        dryRun: false,
      })!.id,
    );
    board.services.sail.update(run.id, { runner: "t3", threadUrl: thread.url });
    const idle = {
      sessions: [],
      threads: [{ threadId: "older", snapshot: { title: "Older", status: "idle" as const, lastActivityAt: null } }],
    };
    // The machine's answer is held on its way while the run that launched the thread ends.
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    const read = vi.spyOn(runner.integrations, "linkStatus").mockImplementation(async () => {
      await held;
      return idle;
    });
    const asking = board.integrations.fleetSync.handBackFinished(machine.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 5));
    board.services.sail.finish(run.id, { status: "succeeded", summary: "Started" });
    answer();
    await asking;
    // Stored after the end, but asked before it: the thread's launch may not have run yet, so it still counts.
    expect(board.services.tasks.summary(task.id).links.find((l) => l.id === thread.id)).toMatchObject({
      snapshot: { status: "idle" },
    });
    expect(liveAgent(board.services, task.id)).toContain("may still be at work");
    // A word asked after the end frees it.
    read.mockResolvedValue(idle);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("sends its settings again to a machine that was updated since", async () => {
    const { board, runner, machine, sync } = await setup();
    await sync();
    expect(runner.services.settings.get().autoReview).toBe(true);
    // The machine's own settings went back to what they were (a reinstall), and it answers as a newer version.
    runner.services.settings.update({ autoReview: false });
    await sync();
    expect(runner.services.settings.get().autoReview).toBe(false);
    board.services.fleet.observe(machine.id, { version: "9.9.9", protocolVersion: 1, platform: null, logins: null });
    await sync();
    expect(runner.services.settings.get().autoReview).toBe(true);
  });
});

describe("a job the board reads on a machine", async () => {
  const script = (taskId: string) => ({
    language: "sh" as const,
    body: "echo hi",
    cwd: "/the/boards/folder",
    taskId,
    env: {},
    context: {},
    timeoutMs: 1_000,
  });
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** The board's work on machines, with the link in the test's hands and a clock that only waiting moves. */
  async function work(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
    // With a repository, so the machine has a folder of the project to run a script in.
    const origin = "git@github.com:acme/app.git";
    const pair = await setup({ remotes: { "/work/app": origin }, ...options });
    // The user chooses the project's folder on the machine first (ADR 0019); a job carries only the project.
    const readOrigin = () => Promise.resolve({ code: 0, stdout: `${origin}\n`, stderr: "" });
    await pair.setUpFor(await copiedProject(pair.project, pair.machine.id, readOrigin));
    const clock = { now: 0 };
    const waits: number[] = [];
    const sent: string[] = [];
    const checks: string[] = [];
    const link = {
      /** Requests that fail before they reach the machine. */
      down: 0,
      /** Whether the board's link to the machine is still making its first try of its routes. */
      comingUp: false,
      /** How far the clock jumps during the next request that fails: the board sleeping in it. */
      jump: 0,
      can: true as boolean | null,
      respond: null as ((path: string, init?: RequestInit) => Response | null) | null,
    };
    const remote = createRemoteWork({
      services: () => pair.board.services,
      fleet: {
        can: () => link.can,
        comingUp: () => link.comingUp,
        check: (id) => {
          checks.push(id);
          return Promise.resolve(pair.board.integrations.fleet.list().machines[0]!);
        },
        request: (id, path, init, opts) => {
          sent.push(`${init?.method ?? "GET"} ${path.split("?")[0]}`);
          if (link.down > 0) {
            link.down -= 1;
            clock.now += link.jump;
            link.jump = 0;
            return Promise.reject(new TypeError("fetch failed"));
          }
          const canned = link.respond?.(path, init);
          return canned ? Promise.resolve(canned) : pair.board.integrations.fleet.request(id, path, init, opts);
        },
      },
      runGit: () => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
      now: () => clock.now,
      sleep: (ms) => {
        waits.push(ms);
        clock.now += ms;
        return Promise.resolve();
      },
      log: { warn: () => {}, info: () => {} },
    });
    return { ...pair, remote, link, waits, sent, clock, checks };
  }

  it("asks again while the machine can't be reached, and starts the job once", async () => {
    const ran: string[] = [];
    const { remote, link, waits, task } = await work({
      runner: {
        runScript: (request) => {
          ran.push(request.cwd);
          return Promise.resolve({
            exitCode: 0,
            output: "hi\n",
            stdout: "hi\n",
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
          });
        },
      },
    });
    // The read of what it refuses below (FLEET_FENCES_PATH), then two tries.
    link.down = 3;
    const result = await remote.script(script(task.id));
    expect(result).toMatchObject({ exitCode: 0, output: "hi\n" });
    expect(waits).toEqual([2_000, 4_000]);
    expect(ran).toHaveLength(1);
  });

  it("gives up on a machine that stays away past the job's time, saying its outcome is unknown", async () => {
    const { remote, link, waits, task } = await work();
    link.down = Number.POSITIVE_INFINITY;
    await expect(remote.script(script(task.id))).rejects.toThrow(
      "engine couldn't be reached, so what became of this is unknown: fetch failed",
    );
    // Backing off to half a minute, for the five minutes of grace.
    expect(Math.max(...waits)).toBe(30_000);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(300_000);
  });

  it("counts the silence from the machine's last answer, however long the job has been going", async () => {
    const { remote, link, waits, clock, task } = await work({
      runner: {
        runScript: () =>
          Promise.resolve({
            exitCode: 0,
            output: "late\n",
            stdout: "late\n",
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
          }),
      },
    });
    let reads = 0;
    link.respond = (path, init) => {
      if (init?.method || !path.startsWith("/fleet/jobs/")) return null;
      reads += 1;
      if (reads > 1) return null;
      // The job has been going for two hours, far past its own second and the grace, when the link drops.
      clock.now += 2 * 60 * 60_000;
      link.down = 3;
      return answer({ id: "x", state: "running", updates: [] });
    };
    expect(await remote.script(script(task.id))).toMatchObject({ exitCode: 0, output: "late\n" });
    expect(waits).toEqual([2_000, 4_000, 8_000]);
  });

  it("doesn't count the board's own sleep: a request it slept through costs no more than its timeout", async () => {
    const { remote, link, waits, checks, task, machine } = await work({
      runner: {
        runScript: () =>
          Promise.resolve({
            exitCode: 0,
            output: "slept\n",
            stdout: "slept\n",
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
          }),
      },
    });
    let reads = 0;
    link.respond = (path, init) => {
      if (init?.method || !path.startsWith("/fleet/jobs/")) return null;
      reads += 1;
      if (reads > 1) return null;
      // The board suspends for four hours in the next read, and wakes to a tunnel that died with it.
      link.down = 1;
      link.jump = 4 * 60 * 60_000;
      return answer({ id: "x", state: "running", updates: [] });
    };
    expect(await remote.script(script(task.id))).toMatchObject({ exitCode: 0, output: "slept\n" });
    expect(waits).toEqual([2_000]);
    // Its routes looked at again at once: a tunnel can keep its port with nothing behind it after a suspend.
    expect(checks).toEqual([machine.id]);
  });

  it("waits for a link still making its first try of its routes without counting it, up to a longer bound", async () => {
    const ok = {
      exitCode: 0,
      output: "back\n",
      stdout: "back\n",
      stderr: "",
      timedOut: false,
      stdoutTruncated: false,
    };
    const { remote, link, waits, checks, task } = await work({ runner: { runScript: () => Promise.resolve(ok) } });
    // Twenty minutes of tries while the board's routes come up, past the five minutes of grace: then it answers.
    link.comingUp = true;
    link.down = 45;
    expect(await remote.script(script(task.id))).toMatchObject({ output: "back\n" });
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(15 * 60_000);
    // Looked at once, not on every try.
    expect(checks).toHaveLength(1);

    // Routes that never come up are given up on all the same, after half an hour.
    const again = await work();
    again.link.comingUp = true;
    again.link.down = Number.POSITIVE_INFINITY;
    await expect(again.remote.script(script(again.task.id))).rejects.toThrow(
      "engine couldn't be reached, so what became of this is unknown",
    );
    const waited = again.waits.reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThan(30 * 60_000 - 30_000);
    expect(waited).toBeLessThanOrEqual(30 * 60_000);
  });

  it("marks a run it gave up on as unreachable on that machine, to be read again, and no other failure", async () => {
    const { board, remote, link, task, machine } = await work();
    const here = { start: () => Promise.reject(new Error("ran on the board")) };
    const run = (key: string, automation = SAIL_START_PLANNED) => {
      const recorded = board.services.sail.record({
        automation,
        candidate: { dedupeKey: key, summary: "start", taskId: task.id, projectId: task.projectId },
        dryRun: false,
      })!;
      return board.services.sail.start(recorded.id);
    };
    const start = (r: ReturnType<typeof run>) =>
      remote.runner(here).start({ run: r, prompt: "Do the task", operation: "taskRun", options: {} });

    const lost = run("lost");
    link.down = Number.POSITIVE_INFINITY;
    await expect(start(lost)).rejects.toThrow("engine couldn't be reached, so what became of this is unknown");
    // As the action ends it, whatever it makes of the error.
    board.services.sail.finish(lost.id, { status: "failed", error: "stopped", needsAttention: true });
    expect(board.services.sail.unreachableOn(machine.id).map((r) => r.id)).toEqual([lost.id]);

    // A job the machine says it lost is its answer, not silence: nothing to read again. (Another automation's run:
    // a later Start planned on the task would make the first history.)
    const forgotten = run("forgotten", SAIL_REVIEW_PRS);
    link.down = 0;
    link.respond = (path, init) =>
      !init?.method && path.startsWith("/fleet/jobs/") ? answer({ id: "x", state: "unknown", updates: [] }) : null;
    await expect(start(forgotten)).rejects.toThrow("engine restarted while this was going");
    board.services.sail.finish(forgotten.id, { status: "failed", error: "cut short", needsAttention: true });
    expect(board.services.sail.unreachableOn(machine.id).map((r) => r.id)).toEqual([lost.id]);
  });

  it("rebuilds a missing interpreter as the error a script action reports, and passes a refusal on", async () => {
    const { remote, link, task } = await work({
      runner: { runScript: () => Promise.reject(new InterpreterMissingError("python3")) },
    });
    const missing = await remote.script(script(task.id))!.catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(InterpreterMissingError);
    expect((missing as Error).message).toBe("python3 not found on PATH");

    link.respond = () => answer({ error: { code: "CONFLICT", message: "#1 isn't held by this machine" } }, 409);
    await expect(remote.script(script(task.id))).rejects.toThrow("#1 isn't held by this machine");
  });

  it("refuses up front on a machine that said it can't run things, sending nothing", async () => {
    const { remote, link, sent, task } = await work();
    link.can = false;
    await expect(remote.script(script(task.id))).rejects.toThrow(
      // A task's command runs in its project's folder there, as a job of the project (ADR 0042).
      "engine runs a version that can't run things without a task it holds; update it first",
    );
    expect(sent).toEqual([]);
  });
});

describe("the board's settings on a machine", async () => {
  it("keeps where the machine's own CLIs are, and skips a setting it can't read without dropping the rest", async () => {
    const { runner } = await setup();
    runner.services.settings.update({ providers: [{ id: "claude-code", enabled: false, cliPath: "/opt/claude" }] });
    runner.integrations.runnerHost.work.applySettings({
      providers: [
        { id: "claude-code", enabled: true, cliPath: "C:\\board\\claude.exe" },
        { id: "codex", enabled: true },
      ],
      reviewMaxRounds: "many",
      autoReview: false,
      machineName: "not the board's to set",
    });
    const settings = runner.services.settings.get();
    expect(settings.providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
      { id: "codex", enabled: true, cliPath: null },
    ]);
    expect(settings.autoReview).toBe(false);
    expect(settings.reviewMaxRounds).toBe(3);
    expect(settings.machineName).toBe("engine");
  });

  it("takes the CLI paths the board set for this machine, and keeps its own for the rest", async () => {
    const { runner } = await setup();
    runner.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
        { id: "antigravity", enabled: true, cliPath: "/opt/agy" },
      ],
    });
    runner.integrations.runnerHost.work.applySettings(
      {
        providers: [
          { id: "claude-code", enabled: true },
          { id: "codex", enabled: true },
          { id: "antigravity", enabled: true },
        ],
      },
      { codex: "/usr/local/bin/codex", antigravity: null },
    );
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
      { id: "codex", enabled: true, cliPath: "/usr/local/bin/codex" },
      { id: "antigravity", enabled: true, cliPath: null },
    ]);
  });

  it("keeps the path of a CLI the board's list leaves out, so adding it again runs the same one", async () => {
    const { runner } = await setup();
    const { work } = runner.integrations.runnerHost;
    runner.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
        { id: "codex", enabled: true },
      ],
    });
    // A new board's list is empty. A provider with no path of its own here has nothing to keep.
    work.applySettings({ providers: [] });
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: false, cliPath: "/opt/claude" },
    ]);
    work.applySettings({ providers: [{ id: "claude-code", enabled: true }] });
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
    ]);
  });

  it("takes the board's path for a CLI its list leaves out, also when it cleared one", async () => {
    const { runner } = await setup();
    const { work } = runner.integrations.runnerHost;
    runner.services.settings.update({
      providers: [
        { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
        { id: "antigravity", enabled: true, cliPath: "/opt/agy" },
      ],
    });
    // Codex was never added here, and Copilot CLI isn't offered, so the settings take no new entry of it.
    work.applySettings(
      { providers: [] },
      { "claude-code": "/usr/local/bin/claude", codex: "/usr/local/bin/codex", antigravity: null, "copilot-cli": "/c" },
    );
    expect(runner.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: false, cliPath: "/usr/local/bin/claude" },
      { id: "codex", enabled: false, cliPath: "/usr/local/bin/codex" },
    ]);
  });

  it("change nothing when sent again", async () => {
    const { runner } = await setup();
    const { work } = runner.integrations.runnerHost;
    runner.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: "/opt/claude" }] });
    const send = () => work.applySettings({ providers: [{ id: "codex", enabled: true }] }, { "copilot-cli": "/c" });
    send();
    const update = vi.spyOn(runner.services.settings, "update");
    send();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("the board's settings after a machine's are reset", async () => {
  it("are sent again though its version is the same", async () => {
    const { runner, net, sync } = await setup();
    const puts = () => net.sent.filter((r) => r.path === "/fleet/settings" && r.method === "PUT").length;
    await sync();
    expect(runner.services.settings.get()).toMatchObject({ autoReview: true, headlessReviewEnabled: true });
    // Its database replaced (or its settings put back by hand) without an update: nothing the board sees changes.
    runner.services.settings.update({ autoReview: false, headlessReviewEnabled: false });
    runner.services.workingCopies.setSettingsRevision(null);
    await sync();
    await sync();
    expect(runner.services.settings.get()).toMatchObject({ autoReview: true, headlessReviewEnabled: true });
    // Settled: it isn't sent them on every round.
    const sent = puts();
    await sync();
    await sync();
    expect(puts()).toBe(sent);
  });
});

describe("a board restart while a machine works", async () => {
  it("leaves the run to be read again on the machine instead of redoing it: the agent there goes on", async () => {
    const { board, task } = await setup();
    const run = board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "review:pr:abc", summary: "review PR #7", taskId: task.id },
      dryRun: false,
    })!;
    board.services.sail.start(run.id);
    const recovered = board.services.sail.recover();
    expect(recovered.ended).toBe(0);
    expect(recovered.reattach.map((r) => r.run.id)).toEqual([run.id]);

    const [after] = board.services.sail.runsForTask(task.id);
    expect(after).toMatchObject({ status: "running", needsAttention: false, dedupeKey: "review:pr:abc" });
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
