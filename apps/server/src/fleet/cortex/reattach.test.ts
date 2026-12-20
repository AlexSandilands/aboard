import {
  SAIL_AUTO_ARCHIVE,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  sailRunEventText,
  type SailRun,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import type { JobUpdate } from "../runner/jobs.ts";
import { createReattacher } from "./reattach.ts";
import { createRemoteWork, type JobEnding } from "./remoteWork.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const REMOTE = "git@github.com:acme/app.git";

/** A board with a task in Planned that a machine holds, its project set up on the machine. */
async function setup() {
  const pair = await createBoardAndRunner();
  stops.push(pair.stop);
  const { board, runner, machine, setUpFor } = pair;
  const project = board.services.projects.create({
    title: "App",
    repository: "github.com/acme/app",
  });
  const copied = {
    id: project.id,
    title: "App",
    remote: "github.com/acme/app",
    remoteUrl: REMOTE,
  };
  await setUpFor(copied);
  await board.integrations.fleet.check(machine.id);
  // The owner's own task, which they approve as they make it.
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    }),
  );
  asOwner(() => board.services.tasks.move(task.id, { status: "planned" }, "user"));
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  /** What the agent on the machine does with the task: the machine keeps no copy, so it is the board's (ADR 0042). */
  const agentMoves = () => board.services.tasks.move(task.id, { status: "in_progress" }, "claude");

  /** A run of the board's that was going on the machine when the board stopped. */
  const going = (automation = SAIL_START_PLANNED, key = `start:${task.id}`): SailRun => {
    const run = board.services.sail.record({
      automation,
      candidate: {
        dedupeKey: key,
        summary: `start ${task.title}`,
        taskId: task.id,
        projectId: project.id,
      },
      dryRun: false,
    })!;
    return board.services.sail.start(run.id);
  };
  /** The machine's record of a run the board sent it (`adopt`), as its job keeps it: in its project, with no task. */
  const adopted = (run: SailRun) =>
    runner.services.sail.adopt({ ...run, taskId: null }, runner.services.workingCopies.projectFor(copied)!.id);
  /** A job for the run, still going in the machine's memory, that the test ends. */
  const job = async (run: SailRun) => {
    let end!: (result: unknown) => void;
    let fail!: (error: Error) => void;
    let update!: JobUpdate;
    runner.integrations.runnerHost.jobs.start(
      { id: run.id, kind: "run", taskId: task.id, params: {} },
      (_request, report) => {
        update = report;
        return new Promise((resolve, reject) => {
          end = resolve;
          fail = reject;
        });
      },
    );
    // The machine starts the work once it has answered.
    await Promise.resolve();
    await Promise.resolve();
    return {
      end: (result: unknown) => end(result),
      fail: (error: Error) => fail(error),
      update: (patch: Record<string, unknown>) => update(patch),
    };
  };
  /** The board starting again: `recover`, then re-attaching to what it left running on the machine. */
  const restart = () => {
    const recovered = board.services.sail.recover();
    return { recovered, done: board.integrations.reattach(recovered.reattach) };
  };
  const runOf = (id: string) => board.services.sail.runsForTask(task.id, 50).find((r) => r.id === id)!;
  return {
    ...pair,
    project,
    task,
    going,
    adopted,
    job,
    restart,
    runOf,
    agentMoves,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("a board restart while a machine works on a run", () => {
  it("leaves the run going, saying so, and still fails one the board ran itself", async () => {
    const { board, project, task, going, restart, runOf } = await setup();
    const there = going();
    const queued = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: {
        dedupeKey: "never-sent",
        summary: "start",
        taskId: task.id,
        projectId: project.id,
      },
      dryRun: false,
    })!;
    const own = board.services.tasks.create({
      projectId: project.id,
      title: "Here",
    });
    const local = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: {
        dedupeKey: "local",
        summary: "start",
        taskId: own.id,
        projectId: project.id,
      },
      dryRun: false,
    })!;
    board.services.sail.start(local.id);

    const { recovered } = restart();
    expect(recovered.ended).toBe(2);
    expect(recovered.reattach.map((r) => r.run.id)).toEqual([there.id]);
    expect(runOf(there.id)).toMatchObject({
      status: "running",
      detail: "Re-attaching to engine after a board restart",
      needsAttention: false,
    });
    // Never sent, so nothing is going on the machine: failed and flagged as before.
    expect(runOf(queued.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
    });
    expect(board.services.sail.runsForTask(own.id)[0]).toMatchObject({
      status: "failed",
      needsAttention: true,
    });
  });

  it("fails a run that started no agent as before: a command or script job goes under an id of its own", async () => {
    const { going, restart, runOf } = await setup();
    const run = going(SAIL_AUTO_ARCHIVE, "archive");
    const { recovered } = restart();
    expect(recovered.reattach).toEqual([]);
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
    });
  });

  it("reads a job still going to its end, with everything it recorded, and judges it once the log is read", async () => {
    const { board, net, task, agentMoves, going, job, restart, runOf } = await setup();
    const run = going();
    const work = await job(run);
    work.update({
      sessionId: "11111111-1111-4111-8111-111111111111",
      runner: "headless",
    });

    const { done } = restart();
    await tick();
    // The agent moves the task and ends: the run is judged by what it did.
    agentMoves();
    work.end({
      runner: "headless",
      costUsd: 0.7,
      result: "Done",
      detail: "Model: haiku",
    });
    await done;

    expect(runOf(run.id)).toMatchObject({
      status: "succeeded",
      summary: "Started #1 headless",
      sessionId: "11111111-1111-4111-8111-111111111111",
      costUsd: 0.7,
      needsAttention: false,
    });
    expect(board.services.tasks.summary(task.id).status).toBe("in_progress");
    // Only read, never started again; and once read, the machine may forget it.
    expect(net.sent.filter((r) => r.path === "/fleet/jobs" && r.method === "POST")).toEqual([]);
    expect(net.sent.some((r) => r.path === `/fleet/jobs/${run.id}` && r.method === "DELETE")).toBe(true);
  });

  it("fails Start planned, flagged, when its agent ended without moving the task", async () => {
    const { job, going, restart, runOf } = await setup();
    const run = going();
    (await job(run)).end({
      runner: "headless",
      costUsd: 0.2,
      result: "Gave up",
    });
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      costUsd: 0.2,
      error: expect.stringContaining("the agent didn't move #1 out of Planned"),
    });
  });

  it("fails and flags a run whose job failed", async () => {
    const { job, going, restart, runOf } = await setup();
    const run = going();
    (await job(run)).fail(new Error("claude: not logged in"));
    await tick();
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      error: "claude: not logged in",
    });
  });

  it("records a run of an automation that acts on its answer, and flags it: the answer wasn't acted on", async () => {
    const { job, going, restart, runOf } = await setup();
    const run = going(SAIL_REVIEW_PRS, "review:pr:abc");
    (await job(run)).end({
      runner: "headless",
      costUsd: 0.3,
      result: "Looks fine",
    });
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      costUsd: 0.3,
      error: expect.stringMatching(/^The board restarted while this run was going\. It finished on engine/),
    });
  });

  it("re-attaches again after a second restart while it was re-attaching", async () => {
    const { agentMoves, going, job, restart, runOf } = await setup();
    const run = going();
    const work = await job(run);
    void restart().done;
    await tick();
    // The board stops again before the job ends: the run is still going, and is re-attached to again.
    const again = restart();
    expect(again.recovered.reattach.map((r) => r.run.id)).toEqual([run.id]);
    agentMoves();
    work.end({ runner: "headless", result: "Done" });
    await again.done;
    expect(runOf(run.id)).toMatchObject({ status: "succeeded" });
  });
});

describe("a job the machine no longer has in memory", () => {
  it("is answered from the machine's record of a run that finished", async () => {
    const { runner, agentMoves, going, adopted, restart, runOf } = await setup();
    const run = going();
    adopted(run);
    agentMoves();
    runner.services.sail.settle(run.id, "succeeded", {
      costUsd: 0.4,
      runner: "headless",
      detail: "Model: haiku",
    });
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "succeeded",
      costUsd: 0.4,
      detail: "Model: haiku",
    });
  });

  it("keeps the flag the machine's runner raised while the run went on (a replaced push guard)", async () => {
    const { runner, agentMoves, going, adopted, restart, runOf } = await setup();
    const run = going();
    adopted(run);
    agentMoves();
    runner.services.sail.update(run.id, { needsAttention: true });
    runner.services.sail.settle(run.id, "succeeded", { runner: "headless" });
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "succeeded",
      needsAttention: true,
    });
  });

  it("is cut short when the machine's own restart failed it", async () => {
    const { runner, going, adopted, restart, runOf } = await setup();
    const run = going();
    adopted(run);
    runner.services.sail.recover();
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      error: "engine restarted while this run was going, so it was cut short",
    });
  });

  it("never started when the machine has no record of it: retired without a flag, so it is tried again", async () => {
    const { board, task, going, restart, runOf } = await setup();
    const run = going();
    await restart().done;
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: false,
      dedupeKey: `retried:${run.id}:start:${task.id}`,
      error: "The board restarted before this run reached the machine",
    });
    expect(board.services.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");

    // The same work cut short so a second time: flagged, so a run that restarts the board can't loop.
    const second = going();
    await restart().done;
    expect(runOf(second.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      dedupeKey: `start:${task.id}`,
    });
  });
});

describe("re-attaching, by how the job ended", () => {
  /** The reattacher on its own, given what reading the job came to. */
  async function ending(result: JobEnding) {
    const { board, machine, going, runOf } = await setup();
    const run = going();
    const forgot: string[] = [];
    const reattacher = createReattacher({
      services: () => board.services,
      work: {
        reattach: () => Promise.resolve(result),
        forgetJob: (_m, id) => forgot.push(id),
      },
      pump: () => Promise.resolve({ more: false, error: null }),
      log: { warn: () => {} },
    });
    await reattacher.reattach(run, machine.id);
    return {
      run: runOf(run.id),
      forgot,
      marked: board.services.sail.unreachableOn(machine.id),
    };
  }

  it("fails and flags what an older machine can't say (a plain unknown), as before", async () => {
    const { run, forgot } = await ending({ kind: "unknown" });
    expect(run).toMatchObject({ status: "failed", needsAttention: true });
    expect(run.error).toContain("It ran on engine, where its agent may still be working");
    expect(forgot).toEqual([]);
  });

  it("fails and flags a machine that couldn't be reached", async () => {
    const { run, marked } = await ending({
      kind: "unreachable",
      error: "engine couldn't be reached",
    });
    expect(run).toMatchObject({ status: "failed", needsAttention: true });
    expect(run.error).toBe("The board restarted while this run was going, and engine couldn't be reached");
    // Read again once the machine is reached.
    expect(marked.map((r) => r.id)).toEqual([run.id]);
  });
});

describe("reading a job again", () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  function work(answers: Array<() => Response>, clock = { now: 0 }) {
    const asked: string[] = [];
    const remote = createRemoteWork({
      services: () => ({ fleet: { get: () => ({ name: "engine" }) } }) as never,
      fleet: {
        request: (_id, path, init) => {
          asked.push(`${init?.method ?? "GET"} ${path}`);
          const next = answers.shift();
          if (!next) return Promise.reject(new TypeError("fetch failed"));
          return Promise.resolve(next());
        },
        can: () => true,
      },
      runGit: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      now: () => clock.now,
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      log: { warn: () => {} },
    });
    return { remote, asked, clock };
  }

  it("follows a running job to its end, handing on every update once, with GETs only", async () => {
    const { remote, asked } = work([
      () =>
        json({
          id: "r",
          state: "running",
          updates: [{ seq: 1, patch: { sessionId: "s" } }],
        }),
      () =>
        json({
          id: "r",
          state: "done",
          updates: [{ seq: 2, patch: { costUsd: 1 } }],
          result: { runner: "headless", result: "ok" },
        }),
    ]);
    const patches: unknown[] = [];
    const ended = await remote.reattach("m", "r", (p) => patches.push(p));
    expect(ended).toEqual({
      kind: "done",
      result: { runner: "headless", result: "ok" },
    });
    expect(patches).toEqual([{ sessionId: "s" }, { costUsd: 1 }]);
    expect(asked).toEqual(["GET /fleet/jobs/r?after=0", "GET /fleet/jobs/r?after=1&wait=8000"]);
  });

  it("answers a job that already ended, failed, or that the machine never got", async () => {
    expect(
      await work([() => json({ id: "r", state: "done", updates: [] })]).remote.reattach("m", "r", () => {}),
    ).toEqual({ kind: "done", result: { result: null } });
    expect(
      await work([
        () =>
          json({
            id: "r",
            state: "failed",
            updates: [],
            error: { message: "boom" },
          }),
      ]).remote.reattach("m", "r", () => {}),
    ).toEqual({ kind: "failed", error: "boom" });
    expect(
      await work([() => json({ id: "r", state: "unknown", updates: [], started: false })]).remote.reattach(
        "m",
        "r",
        () => {},
      ),
    ).toEqual({ kind: "never_started" });
    expect(
      await work([() => json({ id: "r", state: "unknown", updates: [] })]).remote.reattach("m", "r", () => {}),
    ).toEqual({
      kind: "unknown",
    });
  });

  it("keeps asking a machine that can't be reached for the grace period, counted from nothing when it is asked", async () => {
    const { remote, asked, clock } = work([]);
    // However long the board has been up (or asleep) before.
    clock.now = 10 * 60 * 60_000;
    const ended = await remote.reattach("m", "r", () => {});
    expect(ended).toMatchObject({
      kind: "unreachable",
      error: expect.stringContaining("engine couldn't be reached"),
    });
    expect(asked.length).toBeGreaterThan(5);
    expect(asked.every((a) => a.startsWith("GET "))).toBe(true);
    expect(clock.now - 10 * 60 * 60_000).toBeLessThanOrEqual(15 * 60_000);
    expect(clock.now - 10 * 60 * 60_000).toBeGreaterThan(14 * 60_000);
  });

  it("waits for routes still coming up after a boot without counting it, then reads the job", async () => {
    const connected = { now: false };
    let tries = 0;
    const asked: string[] = [];
    const clock = { now: 0 };
    const remote = createRemoteWork({
      services: () => ({ fleet: { get: () => ({ name: "engine" }) } }) as never,
      fleet: {
        request: (_id, path, init) => {
          asked.push(`${init?.method ?? "GET"} ${path}`);
          // Down for the first fifty tries (some twenty minutes, past the grace): an ssh tunnel opening again.
          if ((tries += 1) <= 50) return Promise.reject(new Error("engine isn't connected."));
          connected.now = true;
          return Promise.resolve(
            json({
              id: "r",
              state: "done",
              updates: [],
              result: { result: "ok" },
            }),
          );
        },
        can: () => true,
        comingUp: () => !connected.now,
      },
      runGit: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      now: () => clock.now,
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      log: { warn: () => {} },
    });
    expect(await remote.reattach("m", "r", () => {})).toEqual({
      kind: "done",
      result: { result: "ok" },
    });
    expect(clock.now).toBeGreaterThan(15 * 60_000);
    expect(asked.every((a) => a.startsWith("GET "))).toBe(true);
  });

  it("gives up on routes that never come up once the longer bound is spent", async () => {
    const clock = { now: 0 };
    const remote = createRemoteWork({
      services: () => ({ fleet: { get: () => ({ name: "engine" }) } }) as never,
      fleet: {
        request: () => Promise.reject(new Error("engine isn't connected.")),
        can: () => true,
        comingUp: () => true,
      },
      runGit: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      now: () => clock.now,
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      log: { warn: () => {} },
    });
    expect(await remote.reattach("m", "r", () => {})).toMatchObject({
      kind: "unreachable",
    });
    expect(clock.now).toBeGreaterThan(30 * 60_000 - 30_000);
    expect(clock.now).toBeLessThanOrEqual(30 * 60_000);
  });
});

describe("a run failed because its machine couldn't be reached", () => {
  const UNREACHABLE =
    "Sail's agent stopped before finishing: engine couldn't be reached, so what became of this is unknown: fetch failed";

  /** A run whose job is going on the machine, failed by the board as it lost touch with the machine. */
  async function lost() {
    const ctx = await setup();
    const { board, machine, going, job } = ctx;
    const given = async (key?: string) => {
      const run = going(SAIL_START_PLANNED, key);
      const work = await job(run);
      board.services.sail.finish(run.id, {
        status: "failed",
        error: UNREACHABLE,
        needsAttention: true,
      });
      board.services.sail.markUnreachable(run.id, machine.id);
      return { run, work };
    };
    /** The link drops and comes back: the board reads what it gave up on again. */
    const reconnect = async () => {
      await ctx.link(false);
      await ctx.link(true);
    };
    return { ...ctx, given, reconnect };
  }

  it("is corrected quietly once the machine is back: real outcome, no flag, its inbox entry read", async () => {
    const { board, agentMoves, task, machine, net, given, reconnect, runOf } = await lost();
    const { run, work } = await given();
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
    });
    const inbox = () => board.services.notifications.list().items.filter((n) => n.kind === "sail_failed");
    expect(inbox()).toMatchObject([{ readAt: null }]);

    // Meanwhile the agent there moved the task and finished.
    agentMoves();
    work.end({ runner: "headless", costUsd: 0.6, result: "Done" });
    await reconnect();

    await vi.waitFor(() => expect(runOf(run.id)).toMatchObject({ status: "succeeded" }));
    expect(runOf(run.id)).toMatchObject({
      summary: "Started #1 headless",
      error: null,
      costUsd: 0.6,
      needsAttention: false,
    });
    expect(board.services.tasks.summary(task.id).status).toBe("in_progress");
    expect(board.services.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
    // The one entry it raised, read; nothing new.
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]!.readAt).not.toBeNull();
    const lines = board.services.tasks
      .detail(task.id)
      .events.filter((e) => e.type === "sail_run" && e.payload.status === "corrected");
    expect(lines).toMatchObject([{ payload: { outcome: "succeeded", machine: "engine" } }]);
    // Read, never started again; and nothing left to correct.
    expect(net.sent.filter((r) => r.path === "/fleet/jobs" && r.method === "POST")).toEqual([]);
    expect(board.services.sail.unreachableOn(machine.id)).toEqual([]);
  });

  it("is corrected though the link never seemed to drop: every check that finds the machine looks", async () => {
    const { board, agentMoves, machine, given, runOf } = await lost();
    const { run, work } = await given();
    agentMoves();
    work.end({ runner: "headless", result: "Done" });
    await board.integrations.fleet.check(machine.id);
    await vi.waitFor(() =>
      expect(runOf(run.id)).toMatchObject({
        status: "succeeded",
        needsAttention: false,
      }),
    );
  });

  it("corrects an automation that acts on its answer to what it is: finished there, not acted on, still flagged", async () => {
    const { board, task, machine, going, job, reconnect, runOf } = await lost();
    const run = going(SAIL_REVIEW_PRS, "review:pr:abc");
    const work = await job(run);
    board.services.sail.finish(run.id, {
      status: "failed",
      error: UNREACHABLE,
      needsAttention: true,
    });
    board.services.sail.markUnreachable(run.id, machine.id);
    work.end({ runner: "headless", costUsd: 0.3, result: "Looks fine" });
    await reconnect();

    await vi.waitFor(() =>
      expect(runOf(run.id).error).toBe(
        "It finished on engine once it could be reached again, but what it answered wasn't acted on: look at the task",
      ),
    );
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      needsAttention: true,
      costUsd: 0.3,
    });
    const line = board.services.tasks
      .detail(task.id)
      .events.find((e) => e.type === "sail_run" && e.payload.status === "corrected");
    expect(sailRunEventText(line!.payload)).toBe(
      "Review PRs read again on engine once it could be reached: It finished on engine once it could be reached again, but what it answered wasn't acted on: look at the task",
    );
    expect(board.services.sail.unreachableOn(machine.id)).toEqual([]);
  });

  it("keeps the mark when the machine answers with something other than the job, and tries again", async () => {
    const { board, agentMoves, machine, net, given, reconnect, runOf } = await lost();
    const { run, work } = await given();
    agentMoves();
    work.end({ runner: "headless", result: "Done" });
    let refused = 0;
    let refusing = true;
    net.rewrite = (path, res) => {
      if (path !== `/fleet/jobs/${run.id}` || !refusing) return res;
      refused += 1;
      return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "disk full" } }), { status: 500 });
    };
    await reconnect();
    await vi.waitFor(() => expect(refused).toBeGreaterThan(0));
    await tick();
    // Not how the job ended: the run stands as it was, still to be read again.
    expect(runOf(run.id)).toMatchObject({
      status: "failed",
      error: UNREACHABLE,
    });
    expect(board.services.sail.unreachableOn(machine.id).map((r) => r.id)).toEqual([run.id]);
    expect(net.sent.some((r) => r.path === `/fleet/jobs/${run.id}` && r.method === "DELETE")).toBe(false);

    refusing = false;
    await board.integrations.fleet.check(machine.id);
    await vi.waitFor(() => expect(runOf(run.id)).toMatchObject({ status: "succeeded" }));
  });

  /** A failed Start planned run in the project, on a task of the board's own. */
  const failHere = (ctx: Awaited<ReturnType<typeof lost>>, key: string) => {
    const own = ctx.board.services.tasks.create({
      projectId: ctx.project.id,
      title: key,
    });
    const run = ctx.board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: {
        dedupeKey: key,
        summary: "start",
        taskId: own.id,
        projectId: ctx.project.id,
      },
      dryRun: false,
    })!;
    ctx.board.services.sail.start(run.id);
    ctx.board.services.sail.finish(run.id, {
      status: "failed",
      error: "no worktree",
      needsAttention: true,
    });
  };

  it("lifts the auto-pause its own failure caused", async () => {
    const ctx = await lost();
    const { board, agentMoves, project, given, reconnect, runOf } = ctx;
    failHere(ctx, "one");
    failHere(ctx, "two");
    // The third failure in a row pauses Start planned in the project.
    const { run, work } = await given();
    const paused = () => board.services.sail.isAutoPaused(SAIL_START_PLANNED, project.id);
    expect(paused()).toBe(true);

    agentMoves();
    work.end({ runner: "headless", result: "Done" });
    await reconnect();
    await vi.waitFor(() => expect(runOf(run.id)).toMatchObject({ status: "succeeded" }));
    expect(paused()).toBe(false);
    const pauses = board.services.notifications.list().items.filter((n) => n.title.includes("paused"));
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.readAt).not.toBeNull();
  });

  it("leaves a pause another failure caused", async () => {
    const ctx = await lost();
    const { board, agentMoves, project, given, reconnect, runOf } = ctx;
    const { run, work } = await given();
    failHere(ctx, "one");
    failHere(ctx, "two");
    const paused = () => board.services.sail.isAutoPaused(SAIL_START_PLANNED, project.id);
    expect(paused()).toBe(true);

    agentMoves();
    work.end({ runner: "headless", result: "Done" });
    await reconnect();
    await vi.waitFor(() => expect(runOf(run.id)).toMatchObject({ status: "succeeded" }));
    expect(paused()).toBe(true);
  });

  it("is left alone once done again since, and corrected as failed when its job failed", async () => {
    const { board, machine, net, given, reconnect, runOf } = await lost();
    const old = await given("old");
    old.work.end({ runner: "headless", result: "Done" });
    // Start planned ran on the task again since: that is the run that stands.
    const failed = await given("failed");
    failed.work.fail(new Error("claude: not logged in"));
    await tick();
    await reconnect();

    await vi.waitFor(() =>
      expect(runOf(failed.run.id)).toMatchObject({
        error: "claude: not logged in",
        needsAttention: true,
      }),
    );
    expect(runOf(failed.run.id).status).toBe("failed");
    // The older run's job wasn't even read: it is history.
    expect(runOf(old.run.id)).toMatchObject({
      status: "failed",
      error: UNREACHABLE,
    });
    expect(net.sent.some((r) => r.path === `/fleet/jobs/${old.run.id}` && r.method === "GET")).toBe(false);
    expect(board.services.sail.unreachableOn(machine.id)).toEqual([]);
  });
});
