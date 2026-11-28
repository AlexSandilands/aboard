import { AUTOPILOT_REVIEW_PRS, AUTOPILOT_START_PLANNED, RUN_HERE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { taskRunsOn } from "../../services/runOn.ts";
import { handOverAtStart } from "./startOn.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function setup() {
  const pair = await createBoardAndRunner();
  stops.push(pair.stop);
  const { board } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const task = board.services.tasks.create({
    projectId: project.id,
    title: "Ship the thing",
    plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
  });
  return { ...pair, project, task };
}

type Pair = Awaited<ReturnType<typeof setup>>;
type Board = Pair["board"];

let keys = 0;
/** A run of `automation` on the task, recorded and started as the engine does. */
const runFor = ({ board }: { board: Board }, taskId: string, automation = AUTOPILOT_START_PLANNED, dryRun = false) => {
  const s = board.services;
  const recorded = s.autopilot.record({
    automation,
    candidate: { dedupeKey: `start:${taskId}:${(keys += 1)}`, summary: "start", taskId },
    dryRun,
  })!;
  return { run: dryRun ? recorded : s.autopilot.start(recorded.id) } as const;
};

/** A start that hands the task over, ended as Start planned ends it. */
async function startThere(board: Board, taskId: string) {
  const request = runFor({ board }, taskId);
  await handOverAtStart(board.services, board.integrations.machineSync, request);
  board.services.autopilot.finish(request.run.id, { status: "skipped" });
}

describe("where a task runs, on the board", () => {
  it("resolves the task's choice, then its project's, then this machine", async () => {
    const { board, machine, project, task } = await setup();
    expect(taskRunsOn(board.services, task.id)).toEqual({ machineId: null, machineName: null, source: "board" });
    board.services.projects.update(project.id, { runOn: machine.id });
    expect(taskRunsOn(board.services, task.id)).toMatchObject({ machineId: machine.id, source: "project" });
    board.services.tasks.setRunOn(task.id, RUN_HERE, "user");
    expect(taskRunsOn(board.services, task.id)).toEqual({ machineId: null, machineName: null, source: "task" });
  });

  it("hands the task to its machine when Start planned starts it, and only then", async () => {
    const { board, machine, task } = await setup();
    const sync = board.integrations.machineSync;
    board.services.tasks.setRunOn(task.id, machine.id, "user");

    // Other runs, and a dry run, start nothing anywhere.
    const review = runFor({ board }, task.id, AUTOPILOT_REVIEW_PRS);
    expect(await handOverAtStart(board.services, sync, review)).toBeNull();
    board.services.autopilot.finish(review.run.id, { status: "succeeded" });
    expect(
      await handOverAtStart(board.services, sync, runFor({ board }, task.id, AUTOPILOT_START_PLANNED, true)),
    ).toBeNull();
    expect(board.services.holds.get(task.id)).toBeNull();

    const start = runFor({ board }, task.id);
    const startKey = start.run.dedupeKey;
    expect(await handOverAtStart(board.services, sync, start, () => true)).toEqual({
      machineId: machine.id,
      machineName: machine.name,
      autopilot: true,
    });
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(board.services.tasks.summary(task.id).hold).toMatchObject({ machineName: machine.name });
    // The machine's own Autopilot starts it: the board's run gave up its key, so nothing shares it.
    expect(board.services.autopilot.hasRun(AUTOPILOT_START_PLANNED, startKey, false)).toBe(false);
    expect(board.services.autopilot.runsForTask(task.id)[0]).toMatchObject({
      id: start.run.id,
      dedupeKey: `handover:${task.id}:${start.run.id}`,
    });
    // A second start of the same task leaves the hold as it is.
    expect(await handOverAtStart(board.services, sync, runFor({ board }, task.id))).toBeNull();
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
  });

  it("leaves the run's key as it was when the hand-over fails", async () => {
    const { board, machine, task, link } = await setup();
    board.services.tasks.setRunOn(task.id, machine.id, "user");
    await link(false);
    const start = runFor({ board }, task.id);
    await expect(handOverAtStart(board.services, board.integrations.machineSync, start, () => true)).rejects.toThrow(
      /isn't connected/,
    );
    expect(board.services.holds.get(task.id)).toBeNull();
    // Still the start of this entry into Planned, so the board doesn't start the task again by itself.
    expect(board.services.autopilot.runsForTask(task.id)[0]?.dedupeKey).toBe(start.run.dedupeKey);
  });

  it("keeps the run's key for a machine that doesn't run Autopilot, which the run is sent to", async () => {
    const { board, machine, task } = await setup();
    board.services.tasks.setRunOn(task.id, machine.id, "user");
    const start = runFor({ board }, task.id);
    expect(await handOverAtStart(board.services, board.integrations.machineSync, start, () => false)).toMatchObject({
      autopilot: false,
    });
    expect(board.services.autopilot.runsForTask(task.id)[0]?.dedupeKey).toBe(start.run.dedupeKey);
  });

  it("refuses a hand-over while a board run on the task is going, but not the start doing it", async () => {
    const { board, machine, task } = await setup();
    const sync = board.integrations.machineSync;
    const review = runFor({ board }, task.id, AUTOPILOT_REVIEW_PRS);
    await expect(sync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      /Review PRs is running for #\d+; hand it over once that finishes/,
    );
    board.services.autopilot.finish(review.run.id, { status: "succeeded" });

    board.services.tasks.setRunOn(task.id, machine.id, "user");
    const start = runFor({ board }, task.id);
    await expect(sync.handOver(task.id, machine.id, "user")).rejects.toThrow(/Start planned tasks is running/);
    await handOverAtStart(board.services, sync, start, () => true);
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
  });

  it("keeps a task set to this machine here", async () => {
    const { board, machine, project, task } = await setup();
    board.services.projects.update(project.id, { runOn: machine.id });
    board.services.tasks.setRunOn(task.id, RUN_HERE, "user");
    await handOverAtStart(board.services, board.integrations.machineSync, runFor({ board }, task.id));
    expect(board.services.holds.get(task.id)).toBeNull();
  });
});

describe("pulling a task back", () => {
  it("is refused while a run for it is going there, then takes it back to stay here", async () => {
    const { board, machine, task, sync } = await setup();
    board.services.tasks.setRunOn(task.id, machine.id, "user");
    await startThere(board, task.id);
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    await sync();

    const run = board.services.autopilot.record({
      automation: AUTOPILOT_REVIEW_PRS,
      candidate: { dedupeKey: "review:1", summary: "review PR #1", taskId: task.id },
      dryRun: false,
    })!;
    board.services.autopilot.update(run.id, { status: "running" } as never);
    await expect(board.integrations.machineSync.pullBack(task.id, {}, "user")).rejects.toThrow(
      /Review PRs is running on .* Pull it back once that finishes/,
    );
    expect(board.services.holds.get(task.id)).not.toBeNull();

    board.services.autopilot.finish(run.id, { status: "succeeded", summary: "Reviewed" });
    const detail = await board.integrations.machineSync.pullBack(task.id, {}, "user");
    expect(detail?.hold ?? null).toBeNull();
    expect(detail?.runOn).toBe(RUN_HERE);
    expect(taskRunsOn(board.services, task.id)).toMatchObject({ machineId: null, source: "task" });
  });
});

describe("pulling a task back by force", () => {
  it("doesn't wait for a run on a machine that can't be reached, and says a queued run is queued", async () => {
    const { board, machine, task, link } = await setup();
    board.services.tasks.setRunOn(task.id, machine.id, "user");
    await startThere(board, task.id);
    board.services.autopilot.record({
      automation: AUTOPILOT_REVIEW_PRS,
      candidate: { dedupeKey: "review:2", summary: "review PR #2", taskId: task.id },
      dryRun: false,
    });
    await expect(board.integrations.machineSync.pullBack(task.id, {}, "user")).rejects.toThrow(
      /Review PRs is queued for #\d+\. Pull it back once that finishes/,
    );
    // While the machine answers, force doesn't skip the run: the machine is asked to give the task back.
    await expect(board.integrations.machineSync.pullBack(task.id, { force: true }, "user")).rejects.toThrow(/queued/);
    await link(false);
    const detail = await board.integrations.machineSync.pullBack(task.id, { force: true }, "user");
    expect(detail?.hold ?? null).toBeNull();
    expect(detail?.runOn).toBe(RUN_HERE);
  });
});
