import { SAIL_REVIEW_PRS, SAIL_START_PLANNED } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createSailEngine } from "../../sail/engine.ts";
import { cloudPlacement } from "../../sail/placement.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { canTakeNow, handOverFirst } from "./startOn.ts";
import { taskWorkMachine, workMachine } from "./workWait.ts";

// Sail with a connected machine (docs/features/fleet.md#sail-on-the-machine): the board runs every task's Sail and
// sends a run to the task's machine with the task (ADR 0042), and decides every run of work without a task (ADR 0044);
// the machine takes the board's Sail settings, and its runs and notifications come back through its log.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

/** A headless agent that starts the task it was given, as a real one moves it out of Planned. */
function agentOn(server: Pair["board"], started: RunnerRequest[]): Runner {
  return {
    start(request) {
      started.push(request);
      server.services.tasks.move(request.run.taskId!, { status: "in_progress" }, "claude");
      return Promise.resolve({ runner: "headless", result: "Done" });
    },
  };
}

/** The project as the board sends it to the machine. */
const copiedOf = (project: { id: string; title: string }) => ({
  id: project.id,
  title: project.title,
  remote: "github.com/acme/app",
  remoteUrl: "git@github.com:acme/app.git",
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner(options);
  stops.push(pair.stop);
  const { board, runner } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  board.services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const first = board.services.tasks.create({ projectId: project.id, title: "First", plan });
  board.services.tasks.move(first.id, { status: "planned" }, "user");
  board.services.tasks.update(first.id, { sail: true }, "user");

  const onBoard: RunnerRequest[] = [];
  // As the server's own: no machine runs a task's Sail, as none keeps a copy of it (ADR 0042).
  const boardEngine = createSailEngine({
    services: () => board.services,
    bus: board.bus,
    // As Cortex's own runner: a start of a task set to run on a machine hands it over first.
    runner: handOverFirst(
      { services: () => board.services, sync: board.integrations.fleetSync },
      agentOn(board, onBoard),
    ),
    // As Cortex's own: a start goes with the task to a machine that can take it now.
    placement: cloudPlacement((taskId) => canTakeNow(board.services, board.integrations.fleet, taskId), {
      services: () => board.services,
      workMachine: (work, needsAgent) => workMachine(board.services, board.integrations.fleet, work, needsAgent),
      taskWorkMachine: (taskId, needsAgent) =>
        taskWorkMachine(board.services, board.integrations.fleet, taskId, needsAgent),
    }),
    log: { warn: () => {} },
  });
  const boardPass = async () => {
    await boardEngine.pass();
    await boardEngine.idle();
  };
  /** The user chooses the project's folder on the machine (ADR 0019); its project there. */
  const setUpThere = async () => {
    await pair.setUpFor(copiedOf(project));
    return runner.services.workingCopies.projectFor(copiedOf(project))!;
  };
  return { ...pair, project, first, onBoard, boardPass, setUpThere };
}

describe("Sail on a machine", () => {
  it("raises the machine's notifications in the board's inbox and marks them read when the machine does", async () => {
    const { board, runner, sync } = await setup();
    // A run of an automation pinned to the machine failed there: it has no task.
    runner.services.notifications.notify({
      kind: "sail_failed",
      taskId: null,
      title: "Nightly failed on engine",
      body: "exit 2",
      dedupeKey: "sail_failed:nightly:1",
    });
    await sync();
    expect(board.services.notifications.list().items).toMatchObject([
      { kind: "sail_failed", taskId: null, title: "Nightly failed on engine", readAt: null },
    ]);
    runner.services.notifications.resolve({ keyPrefix: "sail_failed:nightly:" });
    await sync();
    expect(board.services.notifications.list().items).toMatchObject([
      { kind: "sail_failed", readAt: expect.any(String) },
    ]);
  });

  it("puts a machine's number back on the board's without lifting its cap or its quiet hours", async () => {
    const { board, machine } = await setup();
    const { sail } = board.services;
    const quietHours = { enabled: true, start: "20:00", end: "08:00" };
    const kept = { dailySpendCapUsd: 5, quietHours };
    sail.setMachineLimits(machine.id, { maxConcurrent: 3, ...kept });

    expect(sail.setMachineLimits(machine.id, { maxConcurrent: null })).toMatchObject({
      set: kept,
      limits: { maxConcurrent: sail.engine().maxConcurrent, ...kept },
    });
    expect(sail.machineLimits(machine.id).set).not.toHaveProperty("maxConcurrent");
    expect(board.integrations.sailSync.machines()[0]!.ownLimits).toEqual(["dailySpendCapUsd", "quietHours"]);

    // With nothing left of its own, it has no limits of its own.
    sail.setMachineLimits(machine.id, { reset: true });
    sail.setMachineLimits(machine.id, { maxConcurrent: 2 });
    expect(sail.setMachineLimits(machine.id, { maxConcurrent: null })).toMatchObject({ set: null, own: false });
  });

  it("carries Pause Sail and the machine's own limits, and says whether they arrived", async () => {
    const { board, runner, machine, sync, link } = await setup();
    // The machine has the board's Sail as it is.
    await sync();
    board.services.sail.setMachineLimits(machine.id, { maxConcurrent: 3 });
    expect(runner.services.sail.engine().maxConcurrent).toBe(1);

    await link(false);
    board.services.sail.setPaused(true);
    expect(board.integrations.sailSync.machines()).toMatchObject([
      { pauseDelivered: false, ownLimits: ["maxConcurrent"] },
    ]);
    // Its own number only: the other limits still come from the board's.
    board.services.sail.updateEngine({ dailyRunCap: 7 });
    expect(board.services.sail.machineLimits(machine.id).limits).toMatchObject({ maxConcurrent: 3, dailyRunCap: 7 });

    await link(true);
    await sync();
    expect(runner.services.sail.status().paused).toBe(true);
    expect(runner.services.sail.engine().maxConcurrent).toBe(3);
    expect(board.services.sail.engine().maxConcurrent).toBe(1);
    expect(board.integrations.sailSync.machines()).toMatchObject([{ pauseDelivered: true, synced: true }]);
  });

  it("keeps a machine's run when the board tried the same work before pinning it there", async () => {
    const { board, machine, project } = await setup();
    const tried = board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "start:x", summary: "review", projectId: project.id },
      dryRun: false,
    })!;
    board.services.sail.finish(tried.id, { status: "failed", error: "cut short" });
    board.services.sail.keepFromMachine(
      { ...tried, id: "machine-run", status: "succeeded", error: null },
      { id: machine.id, name: "engine" },
    );
    const runs = board.services.sail.runsForProject(project.id);
    expect(runs.find((r) => r.id === "machine-run")).toMatchObject({
      dedupeKey: "start:x",
      machine: { name: "engine" },
    });
    expect(runs.find((r) => r.id === tried.id)?.dedupeKey).toBe(`retried:${tried.id}:start:x`);
  });

  it("never retires a board run that is going: the machine's run under the same key is kept as history", async () => {
    const { board, machine, project } = await setup();
    const going = board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "start:y", summary: "review", projectId: project.id },
      dryRun: false,
    })!;
    board.services.sail.start(going.id);
    const there = { ...going, id: "machine-run", status: "running" as const };
    board.services.sail.keepFromMachine(there, { id: machine.id, name: "engine" });
    // Its later reports keep it there, under the same key as it has on the machine.
    board.services.sail.keepFromMachine(
      { ...there, status: "succeeded", finishedAt: new Date().toISOString() },
      { id: machine.id, name: "engine" },
    );
    const runs = board.services.sail.runsForProject(project.id);
    expect(runs.find((r) => r.id === going.id)).toMatchObject({ dedupeKey: "start:y", status: "running" });
    expect(runs.find((r) => r.id === "machine-run")).toMatchObject({
      dedupeKey: "retried:machine-run:start:y",
      status: "succeeded",
      machine: { name: "engine" },
    });
  });

  it("takes the machine's word for what it has, and sends it again when it lost it", async () => {
    const { board, machine, sync } = await setup();
    await sync();
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: true, pauseDelivered: true }]);
    // A machine whose database was replaced says it has nothing.
    board.integrations.sailSync.observe(machine.id, { revision: null, paused: false });
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: false, pauseDelivered: null }]);
    await sync();
    await sync();
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: true, pauseDelivered: true }]);
  });

  it("ends a machine's runs on the board when nothing on the machine will", async () => {
    const { board, runner, machine, project, sync, setUpThere } = await setup();
    const runnerProject = (await setUpThere()).id;
    // A run of the machine's own Sail in the project, as its review of other people's PRs there.
    const run = runner.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "review:going", summary: "review", projectId: runnerProject },
      dryRun: false,
    })!;
    runner.services.sail.start(run.id);
    const one = run.id;
    await sync();
    expect(board.services.sail.status().active.map((r) => r.id)).toEqual([one]);

    // Its database replaced: the run is gone with it.
    board.services.holds.apply(machine.id, { epoch: "another", head: 0, entries: [] });
    expect(board.services.sail.runsForProject(project.id).find((r) => r.id === one)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("database was replaced"),
    });

    // Removed: the same.
    const other = board.services.sail.record({
      automation: SAIL_REVIEW_PRS,
      candidate: { dedupeKey: "review:other", summary: "review", projectId: project.id },
      dryRun: false,
    })!;
    board.services.sail.keepFromMachine(
      { ...other, id: "machine-going", dedupeKey: "review:machine-going", status: "running" },
      { id: machine.id, name: "engine" },
    );
    await board.integrations.fleet.remove(machine.id);
    expect(board.services.sail.status().active.filter((r) => r.machine)).toEqual([]);
    expect(board.services.sail.runsForProject(project.id).find((r) => r.id === "machine-going")?.error).toContain(
      "engine was removed",
    );
  });
});

describe("Starting a task set to run on a machine", () => {
  it("hands the task over as it starts it, and sends the start there under its own key", async () => {
    // Signed in to Claude there, so an agent can start on it.
    const signedIn = {
      logins: {
        find: (command: string) => `/usr/bin/${command}`,
        run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
      },
    };
    const { board, machine, first, onBoard, boardPass, setUpThere } = await setup({
      runner: { runnerHost: signedIn },
    });
    // A machine takes a start only with an agent to run it and the project set up there.
    board.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
    await setUpThere();
    await board.integrations.fleet.check(machine.id);
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    // The owner approved it as it is, so Sail may start it (cortex.md#approval).
    const gate = board.services.tasks.summary(first.id).gate?.version ?? "";
    asOwner(() => board.services.approvals.approve(first.id, gate));
    await boardPass();
    // One run, sent on (here to the stand-in for the job), and nothing starts it a second time.
    expect(onBoard.map((r) => r.run.taskId)).toEqual([first.id]);
    const [run] = board.services.sail.runsForTask(first.id);
    expect(run?.dedupeKey).toMatch(/^start:/);
    expect(board.services.holds.get(first.id)?.machineId).toBe(machine.id);
    await boardPass();
    expect(onBoard).toHaveLength(1);
  });
});
