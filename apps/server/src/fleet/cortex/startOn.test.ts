import { SAIL_REVIEW_PRS, SAIL_START_PLANNED, RUN_HERE } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import { handOverAtStart } from "./startOn.ts";
import { asOwner } from "../../test/signIn.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function setup() {
  const pair = await createBoardAndRunner();
  stops.push(pair.stop);
  const { board, machine } = pair;
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({
    title: "App",
    repository: remote,
  });
  // The user chooses the project's folder on the machine first (ADR 0019).
  await pair.setUpFor({
    id: project.id,
    title: "App",
    remote,
    remoteUrl: `https://${remote}`,
  });
  await board.integrations.fleet.check(machine.id);
  // The owner's task, approved as they make it.
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    }),
  );
  return { ...pair, project, task };
}

type Pair = Awaited<ReturnType<typeof setup>>;
type Board = Pair["board"];

let keys = 0;
/** A run of `automation` on the task, recorded and started as the engine does. */
const runFor = ({ board }: { board: Board }, taskId: string, automation = SAIL_START_PLANNED, dryRun = false) => {
  const s = board.services;
  const recorded = s.sail.record({
    automation,
    candidate: {
      dedupeKey: `start:${taskId}:${(keys += 1)}`,
      summary: "start",
      taskId,
    },
    dryRun,
  })!;
  return { run: dryRun ? recorded : s.sail.start(recorded.id) } as const;
};

/** A start that hands the task over, ended as Start planned ends it. */
async function startThere(board: Board, taskId: string) {
  const request = runFor({ board }, taskId);
  await handOverAtStart(board.services, board.integrations.fleetSync, request);
  board.services.sail.finish(request.run.id, { status: "skipped" });
}

describe("where a task runs, on the board", () => {
  it("hands the task to its machine when Start planned starts it, and only then", async () => {
    const { board, machine, task } = await setup();
    const sync = board.integrations.fleetSync;
    asOwner(() => board.services.tasks.setRunOn(task.id, machine.id, "user"));

    // Other runs, and a dry run, start nothing anywhere.
    const review = runFor({ board }, task.id, SAIL_REVIEW_PRS);
    expect(await handOverAtStart(board.services, sync, review)).toBeNull();
    board.services.sail.finish(review.run.id, { status: "succeeded" });
    expect(
      await handOverAtStart(board.services, sync, runFor({ board }, task.id, SAIL_START_PLANNED, true)),
    ).toBeNull();
    expect(board.services.holds.get(task.id)).toBeNull();

    const start = runFor({ board }, task.id);
    const startKey = start.run.dedupeKey;
    expect(await handOverAtStart(board.services, sync, start)).toEqual({
      machineId: machine.id,
      machineName: machine.name,
    });
    expect(board.services.holds.get(task.id)).toMatchObject({
      machineId: machine.id,
    });
    expect(board.services.tasks.summary(task.id).hold).toMatchObject({
      machineName: machine.name,
    });
    // The run is sent there with the task, under its own key.
    expect(board.services.sail.runsForTask(task.id)[0]).toMatchObject({ id: start.run.id, dedupeKey: startKey });
    // A second start of the same task leaves the hold as it is.
    expect(await handOverAtStart(board.services, sync, runFor({ board }, task.id))).toBeNull();
    expect(board.services.holds.get(task.id)).toMatchObject({
      machineId: machine.id,
    });
  });
});

describe("pulling a task back", () => {
  it("is refused while a run for it is going there, then takes it back to stay here", async () => {
    const { board, machine, task, sync } = await setup();
    asOwner(() => board.services.tasks.setRunOn(task.id, machine.id, "user"));
    await startThere(board, task.id);
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    await sync();

    const run = board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: {
        dedupeKey: "review:1",
        summary: "review PR #1",
        taskId: task.id,
      },
      dryRun: false,
    })!;
    board.services.sail.update(run.id, { status: "running" } as never);
    await expect(board.integrations.fleetSync.pullBack(task.id, {}, "user")).rejects.toThrow(
      /Review PRs is running on .* Pull it back once that finishes/,
    );
    expect(board.services.holds.get(task.id)).not.toBeNull();

    board.services.sail.finish(run.id, {
      status: "succeeded",
      summary: "Reviewed",
    });
    const detail = await board.integrations.fleetSync.pullBack(task.id, {}, "user");
    expect(detail?.hold ?? null).toBeNull();
    expect(detail?.runOn).toBe(RUN_HERE);
    expect(taskRunsOn(board.services, task.id)).toMatchObject({
      machineId: null,
      source: "task",
    });
  });
});

describe("pulling a task back by force", () => {
  it("doesn't wait for a run on a machine that can't be reached, and says a queued run is queued", async () => {
    const { board, machine, task, link } = await setup();
    asOwner(() => board.services.tasks.setRunOn(task.id, machine.id, "user"));
    await startThere(board, task.id);
    board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: {
        dedupeKey: "review:2",
        summary: "review PR #2",
        taskId: task.id,
      },
      dryRun: false,
    });
    await expect(board.integrations.fleetSync.pullBack(task.id, {}, "user")).rejects.toThrow(
      /Review PRs is queued for #\d+\. Pull it back once that finishes/,
    );
    // While the machine answers, force doesn't skip the run: the machine is asked to give the task back.
    await expect(board.integrations.fleetSync.pullBack(task.id, { force: true }, "user")).rejects.toThrow(/queued/);
    await link(false);
    const detail = await board.integrations.fleetSync.pullBack(task.id, { force: true }, "user");
    expect(detail?.hold ?? null).toBeNull();
    expect(detail?.runOn).toBe(RUN_HERE);
  });
});
