import { SAIL_START_PLANNED, type SailRun } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import type { JobUpdate } from "../runner/jobs.ts";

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
});
