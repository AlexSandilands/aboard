import { SAIL_REVIEW_PRS, SAIL_START_PLANNED } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSailEngine } from "../../sail/engine.ts";
import { boardPlacement, runnerPlacement } from "../../sail/placement.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { handOverFirst } from "./startOn.ts";

// Sail with a connected machine (docs/features/fleet.md#sail-on-the-machine): the board runs every task's Sail and
// sends a run to the task's machine with the task (ADR 0042); the machine runs the scheduled automations pinned to it,
// takes the board's Sail settings, and its runs and notifications come back through its log.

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
  const pair = await createBoardAndRunner({
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    ...options,
  });
  stops.push(pair.stop);
  const { board, runner } = pair;
  const project = board.services.projects.create({
    title: "App",
    workspaceRoot: "/work/app",
  });
  board.services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const first = board.services.tasks.create({
    projectId: project.id,
    title: "First",
    plan,
  });
  board.services.tasks.move(first.id, { status: "planned" }, "user");
  board.services.tasks.update(first.id, { sail: true }, "user");

  const onBoard: RunnerRequest[] = [];
  // As the server's own: no machine runs a task's Sail, as none keeps a copy of it (ADR 0042).
  const runsSail = () => false;
  const boardEngine = createSailEngine({
    services: () => board.services,
    bus: board.bus,
    // As the board's own runner: a start of a task set to run on a machine hands it over first.
    runner: handOverFirst(
      { services: () => board.services, sync: board.integrations.fleetSync, runsSail },
      agentOn(board, onBoard),
    ),
    placement: boardPlacement(() => board.services, runsSail),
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

  it("carries Pause Sail and the machine's own limits, and says whether they arrived", async () => {
    const { board, runner, machine, sync, link } = await setup();
    // The machine has the board's Sail as it is.
    await sync();
    board.services.sail.setMachineLimits(machine.id, { maxConcurrent: 3 });
    expect(runner.services.sail.engine().maxConcurrent).toBe(1);

    await link(false);
    board.services.sail.setPaused(true);
    expect(board.integrations.sailSync.machines()).toMatchObject([{ pauseDelivered: false, ownLimits: true }]);

    await link(true);
    await sync();
    expect(runner.services.sail.status().paused).toBe(true);
    expect(runner.services.sail.engine().maxConcurrent).toBe(3);
    expect(board.services.sail.engine().maxConcurrent).toBe(1);
    expect(board.integrations.sailSync.machines()).toMatchObject([{ pauseDelivered: true, synced: true }]);
  });

  it("runs a scheduled automation pinned to the machine there, and not on the board", async () => {
    const { board, runner, machine, project, sync, cloned, setUpFor } = await setup();
    const custom = board.services.customAutomations.create({
      name: "Nightly",
      trigger: {
        kind: "schedule",
        schedule: { kind: "hourly", everyHours: 1 },
      },
      action: { kind: "shell", command: "echo hi" },
      projectIds: [project.id],
    });
    board.services.customAutomations.setMachine(custom.id, machine.id);
    await sync();
    const there = runner.services.customAutomations.get(custom.id);
    expect(there.machineId).toBe(runner.instanceId);
    const key = `custom:${custom.id}`;
    const automation = (s: typeof board.services) => s.sail.automations().find((a) => a.key === key)!;
    const candidate = { dedupeKey: "x", summary: "run", projectId: project.id };
    expect(
      boardPlacement(
        () => board.services,
        () => true,
      ).owns(candidate, automation(board.services)),
    ).toBe(false);
    const runnerSide = runnerPlacement(() => runner.services, runner.instanceId);
    expect(runnerSide.runsHere(automation(runner.services))).toBe(true);
    expect(runnerSide.owns(candidate, automation(runner.services))).toBe(true);

    // The machine waits for the project it runs in to be set up there (ADR 0019), then switches the automation on
    // there, as the board has it.
    expect(cloned).toEqual([]);
    await setUpFor({
      id: project.id,
      title: project.title,
      remote: "github.com/acme/app",
      remoteUrl: "git@github.com:acme/app.git",
    });
    const cloneThere = await vi.waitFor(() => {
      const found = runner.services.workingCopies.projectFor({
        id: project.id,
        title: "",
        remote: null,
        remoteUrl: null,
      });
      expect(found).not.toBeNull();
      return found!;
    });
    expect(runner.services.sail.resolve(automation(runner.services), cloneThere.id).enabled).toBe(true);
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

  it("sends the automation variables, the board's and the project's", async () => {
    const { board, runner, project, sync, setUpThere } = await setup();
    board.services.settings.update({ automationVariables: [{ name: "jira_key", value: "APP" }] });
    board.services.projects.update(project.id, { variables: [{ name: "team", value: "core" }] });
    const { id } = await setUpThere();
    await sync();
    expect(runner.services.settings.get().automationVariables).toEqual([{ name: "jira_key", value: "APP" }]);
    expect(runner.services.projects.get(id).variables).toEqual([{ name: "team", value: "core" }]);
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

  it("moves a pinned automation's history with the pin, and its task-less retries", async () => {
    const { board, runner, machine, project, sync, setUpThere } = await setup();
    const runnerProject = (await setUpThere()).id;
    const custom = board.services.customAutomations.create({
      name: "Nightly",
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } },
      action: { kind: "shell", command: "echo hi" },
      projectIds: [project.id],
    });
    const key = `custom:${custom.id}`;
    board.services.sail.setScope("project", project.id, key, { mode: "on" });
    // The board ran this slot before the pin.
    const ran = board.services.sail.record({
      automation: key,
      candidate: { dedupeKey: `schedule:${project.id}:0900`, summary: "run", projectId: project.id },
      dryRun: false,
    })!;
    board.services.sail.finish(ran.id, { status: "failed", error: "exit 2" });
    board.services.customAutomations.setMachine(custom.id, machine.id);
    await sync();
    expect(runner.services.sail.hasRun(key, `schedule:${runnerProject}:0900`, false)).toBe(true);
    // A retry of what the board did before the pin, which the machine has as history, reaches it.
    board.services.sail.retry(ran.id, "user");
    await sync();
    expect(runner.services.sail.hasRun(key, `schedule:${runnerProject}:0900`, false)).toBe(false);

    // The machine's own run comes back under the board's id for the project, and a retry on the board reaches it.
    const own = runner.services.sail.record({
      automation: key,
      candidate: { dedupeKey: `schedule:${runnerProject}:1000`, summary: "run", projectId: runnerProject },
      dryRun: false,
    })!;
    runner.services.sail.finish(own.id, { status: "failed", error: "exit 1" });
    await sync();
    const kept = board.services.sail.runsForProject(project.id).find((r) => r.id === own.id)!;
    expect(kept).toMatchObject({ dedupeKey: `schedule:${project.id}:1000`, machine: { name: "engine" } });
    board.services.sail.retry(own.id, "user");
    await sync();
    expect(runner.services.sail.hasRun(key, `schedule:${runnerProject}:1000`, false)).toBe(false);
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
    const { board, machine, first, onBoard, boardPass } = await setup();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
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
