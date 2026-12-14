import {
  NO_CI_WAIT_MS,
  SAIL_MERGE_EPIC_PRS,
  SAIL_START_PLANNED,
  checksWait,
  prWaitsForAgent,
  type PrSnapshot,
  type TaskLink,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workingAgents } from "../../sail/automations/startPlanned.ts";
import { createSailEngine } from "../../sail/engine.ts";
import { boardPlacement, runnerPlacement } from "../../sail/placement.ts";
import type { ShellRequest } from "../shellCommand.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import type { EpicMergeInput, EpicPrInput } from "../gitHost.ts";
import { NO_GIT_HOSTS, type GitHostActions } from "../gitHosts.ts";
import { asRunnerRequest } from "./runnerWork.ts";
import { handOverFirst } from "./startOn.ts";

// Sail on a connected machine (docs/features/fleet.md#sail-on-the-machine): the machine runs the
// board's automations over the tasks it holds, the board leaves those tasks alone, and the machine's runs and
// notifications come back through its log.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

/** A headless agent that starts the task it was given, as a real one moves it out of Planned; or fails, when told to. */
function agentOn(server: Pair["runner"], started: RunnerRequest[], fail: { next: boolean } = { next: false }): Runner {
  return {
    start(request) {
      started.push(request);
      if (fail.next) {
        fail.next = false;
        return Promise.reject(new Error("The agent couldn't start"));
      }
      server.services.tasks.move(request.run.taskId!, { status: "in_progress" }, "claude");
      return Promise.resolve({ runner: "headless", result: "Done" });
    },
  };
}

async function setup(
  options: Parameters<typeof createBoardAndRunner>[0] = {},
  /** What each side's Sail does on the git host, given that side's server. */
  gitHostsOf?: (server: Pair["board"]) => GitHostActions,
) {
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
  const second = board.services.tasks.create({
    projectId: project.id,
    title: "Second",
    plan,
    blockedBy: [first.id],
  });
  for (const task of [first, second]) {
    board.services.tasks.move(task.id, { status: "planned" }, "user");
    board.services.tasks.update(task.id, { sail: true }, "user");
  }

  const onRunner: RunnerRequest[] = [];
  const onBoard: RunnerRequest[] = [];
  /** Set to make the runner's next agent fail. */
  const fail = { next: false };
  const runnerEngine = createSailEngine({
    services: () => runner.services,
    bus: runner.bus,
    runner: agentOn(runner, onRunner, fail),
    placement: runnerPlacement(() => runner.services, runner.instanceId),
    ...(gitHostsOf ? { gitHosts: gitHostsOf(runner) } : {}),
    reminders: false,
    log: { warn: () => {} },
  });
  /** Set false to make the machine one from before Sail ran there, as the board's start sees it. */
  const machineRuns = { sail: null as boolean | null };
  const runsSail = (id: string) => machineRuns.sail ?? board.integrations.fleet.can(id, "sail");
  const boardEngine = createSailEngine({
    services: () => board.services,
    bus: board.bus,
    // As the board's own runner: a start of a task set to run on a machine hands it over first.
    runner: handOverFirst(
      { services: () => board.services, sync: board.integrations.fleetSync, runsSail },
      agentOn(board, onBoard),
    ),
    placement: boardPlacement(() => board.services, runsSail),
    ...(gitHostsOf ? { gitHosts: gitHostsOf(board) } : {}),
    log: { warn: () => {} },
  });
  /** A pass of the runner's engine, with its agents done. */
  const runnerPass = async () => {
    await runnerEngine.pass();
    await runnerEngine.idle();
  };
  const boardPass = async () => {
    await boardEngine.pass();
    await boardEngine.idle();
  };
  return {
    ...pair,
    project,
    first,
    second,
    onRunner,
    onBoard,
    runnerPass,
    boardPass,
    boardEngine,
    fail,
    machineRuns,
  };
}

describe("Sail on a machine", () => {
  it("runs the board's switches over the tasks the machine holds, and the board leaves them alone", async () => {
    const { board, runner, machine, first, second, onRunner, onBoard, runnerPass, boardPass, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");

    // The board's switch reached the machine, under the machine's own id for the project.
    const runnerProject = runner.services.tasks.summary(first.id).projectId;
    const startPlanned = runner.services.sail.automations().find((a) => a.key === SAIL_START_PLANNED)!;
    expect(runner.services.sail.resolve(startPlanned, runnerProject).enabled).toBe(true);

    await boardPass();
    expect(onBoard).toEqual([]);

    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([first.id]);
    // A runner's runs start from origin, and go headless unless its T3 Code can take them (runnerWork.test.ts).
    expect(asRunnerRequest(onRunner[0]!)).toMatchObject({
      options: { runner: "headless" },
      workspace: { fromOrigin: true },
    });

    await sync();
    expect(board.services.tasks.summary(first.id).status).toBe("in_progress");
    const runs = board.services.sail.runsForTask(first.id);
    expect(runs).toMatchObject([
      {
        automation: SAIL_START_PLANNED,
        status: "succeeded",
        machine: { id: machine.id, name: "engine" },
        // The folder it ran in there: the project's checkout on the machine, not the board's.
        checkoutPath: runner.services.projects.get(runnerProject).workspaceRoot,
      },
    ]);
    expect(runs[0]!.checkoutPath).not.toBe(board.services.projects.get(first.projectId).workspaceRoot);
    // The board's own limits don't count what ran on the machine.
    expect(board.services.sail.usage([SAIL_START_PLANNED], new Date(0).toISOString()).started).toBe(0);
    expect(board.services.sail.usage([SAIL_START_PLANNED], new Date(0).toISOString(), machine.id).started).toBe(1);
  });

  it("keeps a chain going while the board can't be reached, and the board catches up", async () => {
    const { board, runner, machine, first, second, onRunner, runnerPass, sync, link } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");
    await runnerPass();

    await link(false);
    // The agent finishes the first task; the machine starts the one it blocked by itself.
    runner.services.tasks.move(first.id, { status: "done" }, "claude");
    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([first.id, second.id]);

    await link(true);
    await sync();
    expect(board.services.tasks.summary(first.id).status).toBe("done");
    expect(board.services.tasks.summary(second.id).status).toBe("in_progress");
    expect(board.services.sail.runsForTask(second.id)).toMatchObject([
      { status: "succeeded", machine: { name: "engine" } },
    ]);
  });

  it("starts a held task once a blocker the board holds finishes there", async () => {
    const { board, machine, first, second, onRunner, onBoard, runnerPass, boardPass, sync } = await setup();
    // Only the second goes to the machine: the first stays on the board, and the board starts it.
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");
    await boardPass();
    expect(onBoard.map((r) => r.run.taskId)).toEqual([first.id]);
    await runnerPass();
    expect(onRunner).toEqual([]);

    board.services.tasks.move(first.id, { status: "done" }, "user");
    await sync();
    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([second.id]);
  });

  it("hands over dependents that resolve to the same machine and leaves those that resolve to the board", async () => {
    let machineId = "";
    let onBoardId = "";
    const { board, machine, first, second, project } = await setup({
      board: { machineFor: (taskId) => (taskId === onBoardId ? null : machineId) },
    });
    machineId = machine.id;
    const elsewhere = board.services.tasks.create({
      projectId: project.id,
      title: "Third",
      blockedBy: [second.id],
    });
    const stays = board.services.tasks.create({
      projectId: project.id,
      title: "Fourth",
      blockedBy: [first.id],
    });
    onBoardId = stays.id;
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    expect(board.services.holds.get(second.id)?.machineId).toBe(machine.id);
    expect(board.services.holds.get(elsewhere.id)?.machineId).toBe(machine.id);
    expect(board.services.holds.get(stays.id)).toBeNull();
  });

  it("raises the machine's notifications in the board's inbox and marks them read when the machine does", async () => {
    const { board, runner, machine, first, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    runner.services.attention.request(first.id, "Which database?", "claude");
    await sync();
    expect(board.services.notifications.list().items).toMatchObject([
      {
        kind: "agent_request",
        taskId: first.id,
        body: expect.stringContaining("Which database?"),
        readAt: null,
      },
    ]);
    runner.services.attention.clear(first.id, "user");
    await sync();
    expect(board.services.notifications.list().items).toMatchObject([
      { kind: "agent_request", readAt: expect.any(String) },
    ]);
  });

  it("carries Pause Sail and the machine's own limits, and says whether they arrived", async () => {
    const { board, runner, machine, first, onRunner, runnerPass, sync, link } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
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
    await runnerPass();
    expect(onRunner).toEqual([]);
  });

  it("has no more of its runs going at once than the limit the board keeps for it", async () => {
    const { board, project, machine, first, onRunner, runnerPass, sync } = await setup();
    const more = ["Third", "Fourth", "Fifth"].map((title) => {
      const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
      const task = board.services.tasks.create({ projectId: project.id, title, plan });
      board.services.tasks.move(task.id, { status: "planned" }, "user");
      board.services.tasks.update(task.id, { sail: true }, "user");
      return task.id;
    });
    for (const id of [first.id, ...more]) await board.integrations.fleetSync.handOver(id, machine.id, "user");
    board.services.sail.setMachineLimits(machine.id, { maxConcurrent: 2 });
    await sync();
    // One pass fills the room there is.
    await runnerPass();
    expect(onRunner).toHaveLength(2);
    // The board's own limit is its own.
    expect(board.services.sail.engine().maxConcurrent).toBe(1);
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

  it("keeps a machine's run when the board tried the same work before handing the task over", async () => {
    const { board, machine, first } = await setup();
    const tried = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:x", summary: "start", taskId: first.id },
      dryRun: false,
    })!;
    board.services.sail.finish(tried.id, { status: "failed", error: "cut short" });
    board.services.sail.keepFromMachine(
      { ...tried, id: "machine-run", status: "succeeded", error: null },
      { id: machine.id, name: "engine" },
    );
    const runs = board.services.sail.runsForTask(first.id);
    expect(runs.find((r) => r.id === "machine-run")).toMatchObject({
      dedupeKey: "start:x",
      machine: { name: "engine" },
    });
    expect(runs.find((r) => r.id === tried.id)?.dedupeKey).toBe(`retried:${tried.id}:start:x`);
  });

  it("never retires a board run that is going: the machine's run under the same key is kept as history", async () => {
    const { board, machine, first } = await setup();
    const going = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:y", summary: "start", taskId: first.id },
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
    const runs = board.services.sail.runsForTask(first.id);
    expect(runs.find((r) => r.id === going.id)).toMatchObject({ dedupeKey: "start:y", status: "running" });
    expect(runs.find((r) => r.id === "machine-run")).toMatchObject({
      dedupeKey: "retried:machine-run:start:y",
      status: "succeeded",
      machine: { name: "engine" },
    });
  });

  it("retries a machine's failed run on the machine when it is retried on the board", async () => {
    const { board, runner, machine, first, onRunner, runnerPass, sync, fail } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    fail.next = true;
    await runnerPass();
    await sync();
    const failed = board.services.sail.runsForTask(first.id).find((r) => r.status === "failed")!;
    expect(failed.machine?.name).toBe("engine");

    // Nothing runs again on its own: the key is taken on the machine.
    await runnerPass();
    expect(onRunner).toHaveLength(1);

    board.services.sail.retry(failed.id, "user");
    await sync();
    expect(runner.services.sail.runsForTask(first.id)[0]!.dedupeKey).toMatch(/^retried:/);
    await runnerPass();
    expect(onRunner).toHaveLength(2);
    expect(runner.services.tasks.summary(first.id).status).toBe("in_progress");
  });

  it("hands over the task's earlier runs as history the machine dedupes on but doesn't count against its caps", async () => {
    const { board, runner, machine, first } = await setup();
    const done = board.services.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "review:pr:abc", summary: "review", taskId: first.id },
      dryRun: false,
    })!;
    board.services.sail.finish(done.id, { status: "succeeded" });
    const earlier = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:earlier", summary: "start", taskId: first.id },
      dryRun: false,
    })!;
    board.services.sail.start(earlier.id);
    board.services.sail.finish(earlier.id, { status: "failed", error: "cut short", costUsd: 4 });
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    expect(runner.services.sail.hasRun("review_prs", "review:pr:abc", false)).toBe(true);
    expect(runner.services.sail.hasRun(SAIL_START_PLANNED, "start:earlier", false)).toBe(true);
    expect(runner.services.sail.usage([SAIL_START_PLANNED], new Date(0).toISOString())).toMatchObject({
      started: 0,
      spendUsd: 0,
    });
    // History, not news: the machine doesn't send it back as its own.
    expect(board.services.sail.runsForTask(first.id).find((r) => r.id === done.id)?.machine ?? null).toBeNull();
  });

  it("doesn't raise twice what the board raised for its own edit", async () => {
    const { board, machine, first, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    board.services.attention.request(first.id, "Look here", "user");
    await sync();
    await sync();
    expect(board.services.notifications.list().items.filter((n) => n.kind === "agent_request")).toHaveLength(1);
  });

  it("sends the automation variables, the board's and the project's", async () => {
    const { board, runner, machine, first, project, sync } = await setup();
    board.services.settings.update({ automationVariables: [{ name: "jira_key", value: "APP" }] });
    board.services.projects.update(project.id, { variables: [{ name: "team", value: "core" }] });
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await sync();
    expect(runner.services.settings.get().automationVariables).toEqual([{ name: "jira_key", value: "APP" }]);
    const there = runner.services.projects.get(runner.services.tasks.summary(first.id).projectId);
    expect(there.variables).toEqual([{ name: "team", value: "core" }]);
  });

  it("takes the machine's word for what it has, and sends it again when it lost it", async () => {
    const { board, machine, first, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await sync();
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: true, pauseDelivered: true }]);
    // A machine whose database was replaced says it has nothing.
    board.integrations.sailSync.observe(machine.id, { revision: null, paused: false });
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: false, pauseDelivered: null }]);
    await sync();
    await sync();
    expect(board.integrations.sailSync.machines()).toMatchObject([{ synced: true, pauseDelivered: true }]);
  });

  it("puts a run back as it was when the machine refuses its retry", async () => {
    const { board, machine, first, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    // A run the machine doesn't have (made on the board after the hand-over).
    const later = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:later", summary: "start", taskId: first.id },
      dryRun: false,
    })!;
    board.services.sail.finish(later.id, { status: "failed", error: "nope", needsAttention: true });
    board.services.sail.retry(later.id, "user");
    await sync();
    expect(board.services.sail.runsForTask(first.id).find((r) => r.id === later.id)).toMatchObject({
      dedupeKey: "start:later",
      needsAttention: true,
    });
  });

  it("stops a command the machine's own Sail runs for a task it has to give up", async () => {
    const commands: ShellRequest[] = [];
    const { board, runner, machine, first, project, runnerPass, sync } = await setup({
      runner: {
        runShell: (request) => {
          commands.push(request);
          // As a killed process does: it ends with no exit code.
          return new Promise((resolve) => {
            request.signal?.addEventListener("abort", () => resolve({ exitCode: null, output: "", timedOut: false }));
          });
        },
      },
    });
    board.services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "off" });
    const custom = board.services.customAutomations.create({
      name: "Deploy",
      trigger: { kind: "status_change", to: "in_progress" },
      action: { kind: "shell", command: "./deploy.sh" },
    });
    const key = `custom:${custom.id}`;
    board.services.sail.setScope("project", project.id, key, { mode: "on" });
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await sync();
    runner.services.tasks.move(first.id, { status: "in_progress" }, "claude");
    const passed = runnerPass();
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({ command: "./deploy.sh", taskId: first.id });

    const report = await runner.integrations.runnerHost.release.giveUp(first.id);
    expect(report).toMatchObject({ stopped: ["a command"], left: [] });
    await passed;
    expect(runner.services.sail.runsForTask(first.id).find((r) => r.automation === key)).toMatchObject({
      status: "skipped",
      summary: expect.stringContaining("Stopped: "),
    });
  });

  it("moves a pinned automation's history with the pin, and its task-less retries", async () => {
    const { board, runner, machine, first, project, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    const runnerProject = runner.services.tasks.summary(first.id).projectId;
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
    const { board, runner, machine, first, second, sync } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");
    const going = (taskId: string) => {
      const run = runner.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `start:${taskId}:going`, summary: "start", taskId },
        dryRun: false,
      })!;
      runner.services.sail.start(run.id);
      return run.id;
    };
    const one = going(first.id);
    await sync();
    expect(board.services.sail.status().active.map((r) => r.id)).toEqual([one]);

    // Its database replaced: the run is gone with it.
    board.services.holds.apply(machine.id, { epoch: "another", head: 0, entries: [], held: [] });
    expect(board.services.sail.runsForTask(first.id).find((r) => r.id === one)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("database was replaced"),
    });

    // Removed: the same.
    const other = board.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:other", summary: "start", taskId: second.id },
      dryRun: false,
    })!;
    board.services.sail.keepFromMachine(
      { ...other, id: "machine-going", dedupeKey: "start:machine-going", status: "running" },
      { id: machine.id, name: "engine" },
    );
    await board.integrations.fleet.remove(machine.id);
    expect(board.services.sail.status().active.filter((r) => r.machine)).toEqual([]);
    expect(board.services.sail.runsForTask(second.id).find((r) => r.id === "machine-going")?.error).toContain(
      "engine was removed",
    );
  });
});

describe("A held task of an epic with an integration branch", () => {
  const BRANCH = "epic/3-checkout";
  const PR = "https://github.com/acme/app/pull/7";
  const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
    state: "open",
    title: "Add the thing",
    checks: "passing",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef: "feat/thing",
    baseRef: BRANCH,
    updatedAt: null,
    headOid: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    ...over,
  });

  async function withHosts() {
    /** What each side did on the git host, in order. */
    const did: Array<{ on: "board" | "engine"; what: string; input: EpicMergeInput | EpicPrInput | null }> = [];
    const all = await setup({}, (server) => {
      const on = server.config.role === "runner" ? "engine" : "board";
      return {
        ...NO_GIT_HOSTS,
        mergeIntoEpicBranch: async (link, input) => {
          did.push({ on, what: "merge into epic", input });
          // As the real one: the refreshed snapshot says merged, which moves the task to Done.
          server.services.links.setSnapshot(link.id, snapshot({ state: "merged" }));
          return { method: "merge" };
        },
        mergeAutoMergeTask: async () => {
          did.push({ on, what: "merge into main", input: null });
          throw new Error("merge_task_pr only merges into the default branch");
        },
        ensureEpicPr: async (input) => {
          did.push({ on, what: "open the epic's PR", input });
          return { number: 90, url: "https://github.com/acme/app/pull/90", created: true };
        },
      };
    });
    const { board, runner, project, first } = all;
    // Into main as well: a task the machine doesn't know the epic of would go there.
    board.services.sail.setScope("project", project.id, SAIL_MERGE_EPIC_PRS, {
      mode: "on",
      config: { intoMain: true },
    });
    for (const task of [all.first, all.second]) {
      board.services.tasks.update(task.id, { autoMerge: true, autoReview: false }, "user");
    }
    const makeEpic = () => {
      const epic = board.services.tasks.createEpic(
        { projectId: project.id, title: "Checkout" },
        [all.first.id, all.second.id],
        "user",
      );
      board.services.tasks.setDelivery(epic.id, "integration", BRANCH, "user");
      return epic;
    };
    /** The agent on the machine opens the first task's PR against the epic's branch, and it goes green. */
    const openPr = () => {
      runner.services.links.add(first.id, { value: PR }, "claude");
      runner.services.tasks.move(first.id, { status: "review" }, "claude");
      const link = runner.services.tasks.summary(first.id).links.find((l) => l.kind === "pr")!;
      runner.services.links.setSnapshot(link.id, snapshot());
    };
    return { ...all, did, makeEpic, openPr };
  }

  it("is merged there by the machine; the board opens the epic's PR, and the next task starts from the branch", async () => {
    const { board, machine, first, second, did, makeEpic, openPr, onRunner, runnerPass, boardPass, sync } =
      await withHosts();
    const epic = makeEpic();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");
    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([first.id]);
    openPr();
    await sync();
    // Held by the machine, so it isn't the board's to merge.
    await boardPass();
    expect(did).toEqual([]);

    await runnerPass();
    expect(did).toMatchObject([{ on: "engine", what: "merge into epic", input: { base: BRANCH } }]);
    // The merge freed the next task, which starts from the branch the first is now in.
    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([first.id, second.id]);
    expect(asRunnerRequest(onRunner[1]!)).toMatchObject({ workspace: { prBase: BRANCH, fromOrigin: true } });
    // The epic's PR isn't the machine's: it has only the tasks it holds.
    expect(did).toHaveLength(1);

    await sync();
    expect(board.services.tasks.summary(first.id).status).toBe("done");
    await boardPass();
    expect(did.slice(1)).toMatchObject([{ on: "board", what: "open the epic's PR", input: { head: BRANCH } }]);
    expect(board.services.tasks.summary(epic.id).links.map((l) => l.url)).toContain(
      "https://github.com/acme/app/pull/90",
    );
  });

  it("brings back when the machine first saw the PR's head, so a wait for checks isn't cut short", async () => {
    const { board, runner, machine, first, makeEpic, openPr, sync } = await withHosts();
    makeEpic();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    openPr();
    const seen = "2026-12-14T10:00:00.000Z";
    const prOf = (server: typeof board) => {
      const link = server.services.tasks.summary(first.id).links.find((l) => l.kind === "pr")!;
      return link.kind === "pr" ? link : null;
    };
    runner.services.links.setSnapshot(prOf(runner)!.id, snapshot({ checks: "none", headSeenAt: seen }));
    await sync();
    expect(prOf(board)?.snapshot?.headSeenAt).toBe(seen);
    // And the board's own next read of the same head keeps it.
    board.services.links.setSnapshot(prOf(board)!.id, snapshot({ checks: "none" }));
    expect(prOf(board)?.snapshot?.headSeenAt).toBe(seen);
  });

  it("doesn't take a later edit on the machine for a read made after the wait in a repository with no CI", async () => {
    const { board, runner, machine, first, makeEpic, openPr, sync } = await withHosts();
    makeEpic();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    openPr();
    const prOf = (server: typeof board) =>
      server.services.tasks.summary(first.id).links.find((l) => l.kind === "pr") as Extract<TaskLink, { kind: "pr" }>;
    // Read just after the push, and not again before the task was edited, well past the minute.
    const seen = Date.now() - 2 * NO_CI_WAIT_MS;
    const headSeenAt = new Date(seen).toISOString();
    runner.services.links.setSnapshot(prOf(runner).id, snapshot({ checks: "none", noCi: true, headSeenAt }));
    await sync();
    expect(prOf(board).snapshot?.noCi).toBe(true);
    expect(checksWait(prOf(board), Date.now())).toBe(seen + NO_CI_WAIT_MS);
    // The board's own read settles it.
    board.services.links.setSnapshot(prOf(board).id, snapshot({ checks: "none", noCi: true }));
    expect(checksWait(prOf(board), Date.now())).toBeNull();
  });

  it("is merged there when the epic was made, and got its branch, after the hand-over", async () => {
    const { board, runner, machine, first, did, makeEpic, openPr, runnerPass, sync } = await withHosts();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await runnerPass();
    makeEpic();
    await sync();
    openPr();
    await runnerPass();
    expect(did).toMatchObject([{ on: "engine", what: "merge into epic", input: { base: BRANCH } }]);
    expect(runner.services.tasks.summary(first.id).status).toBe("done");
  });

  it("isn't merged into main, nor tried, when the machine hasn't heard of the epic", async () => {
    const { board, runner, machine, first, did, openPr, runnerPass } = await withHosts();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    await runnerPass();
    openPr();
    await runnerPass();
    await runnerPass();
    expect(did).toEqual([]);
    const runs = runner.services.sail.runsForTask(first.id).filter((r) => r.automation === SAIL_MERGE_EPIC_PRS);
    expect(runs).toMatchObject([{ status: "skipped", needsAttention: true }]);
    expect(runs[0]!.summary).toContain(`PR #7 goes into ${BRANCH}`);
  });
});

describe("Starting a task set to run on a machine", () => {
  it("starts it once, there: the board hands it over and the machine's Sail starts it", async () => {
    const { board, runner, machine, first, onRunner, onBoard, runnerPass, boardPass, sync } = await setup();
    board.services.tasks.setRunOn(first.id, machine.id, "user");

    await boardPass();
    expect(onBoard).toEqual([]);
    expect(board.services.holds.get(first.id)?.machineId).toBe(machine.id);
    // The board's run only handed the task over: under a key of its own, skipped, with nothing to retry.
    const [handed] = board.services.sail.runsForTask(first.id);
    expect(handed).toMatchObject({
      automation: SAIL_START_PLANNED,
      status: "skipped",
      dedupeKey: `handover:${first.id}:${handed!.id}`,
      summary: "Handed #1 to engine; its Sail starts it there",
      needsAttention: false,
      machine: null,
    });

    await runnerPass();
    await runnerPass();
    expect(onRunner.map((r) => r.run.taskId)).toEqual([first.id]);
    expect(runner.services.sail.runsForTask(first.id)).toHaveLength(1);

    await sync();
    await boardPass();
    expect(onBoard).toEqual([]);
    const runs = board.services.sail.runsForTask(first.id);
    expect(runs).toHaveLength(2);
    // The machine's run is the start, and the board's hand-over is never retired under it.
    const there = runs.find((r) => r.machine);
    expect(there?.status).toBe("succeeded");
    expect(there?.dedupeKey.startsWith(`start:${first.id}:`)).toBe(true);
    expect(runs.find((r) => r.id === handed!.id)?.dedupeKey).toBe(handed!.dedupeKey);
    expect(runs.some((r) => r.dedupeKey.startsWith("retried:"))).toBe(false);
  });

  it("leaves the board's room to its own tasks once one is handed over, before the machine's run is back", async () => {
    const { board, project, machine, first, onBoard, boardPass } = await setup();
    board.services.sail.updateEngine({ maxConcurrent: 1 });
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    await boardPass();
    // Ready only once the first is held there.
    const here = board.services.tasks.create({
      projectId: project.id,
      title: "Here",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    board.services.tasks.move(here.id, { status: "planned" }, "user");
    board.services.tasks.update(here.id, { sail: true }, "user");

    await boardPass();
    // The machine hasn't started the first yet: it holds the task, so the one slot is the board's own task's.
    expect(board.services.holds.get(first.id)?.machineId).toBe(machine.id);
    expect(onBoard.map((r) => r.run.taskId)).toEqual([here.id]);
  });

  it("doesn't start the task again while the hand-over is still going", async () => {
    const { board, machine, first, onBoard, boardEngine, net } = await setup();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    // The machine takes its time answering the hand-over (a first clone, say).
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    net.rewrite = async (path, res) => {
      if (path === "/fleet/tasks") await answered;
      return res;
    };
    await boardEngine.pass();
    await vi.waitFor(() => expect(net.sent.some((r) => r.path === "/fleet/tasks")).toBe(true));
    // Its key is still the start's: another pass meanwhile finds it taken.
    expect(board.services.sail.runsForTask(first.id)[0]?.dedupeKey).toMatch(/^start:/);
    await boardEngine.pass();
    answer();
    await boardEngine.idle();
    expect(onBoard).toEqual([]);
    expect(board.services.sail.runsForTask(first.id)).toMatchObject([
      { status: "skipped", dedupeKey: expect.stringMatching(/^handover:/) as unknown },
    ]);
  });

  it("gives the machine's run as it ended once the board is back, with no flag", async () => {
    const { board, machine, first, onRunner, runnerPass, boardPass, sync, link, clock } = await setup();
    // On the board's own clock, so the check for a start that never came looks too.
    clock.now = new Date();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    await boardPass();

    // The board sleeps; the machine starts the task and its agent gets going.
    await link(false);
    await runnerPass();
    expect(onRunner).toHaveLength(1);
    clock.now = new Date(clock.now.getTime() + 60 * 60_000);
    await link(true);
    await sync();
    clock.now = new Date(clock.now.getTime() + 60 * 60_000);
    await sync();

    const task = board.services.tasks.summary(first.id);
    expect(task.status).toBe("in_progress");
    expect(task.attentionRequest).toBeNull();
    const runs = board.services.sail.runsForTask(first.id);
    expect(runs.filter((r) => r.machine)).toMatchObject([{ status: "succeeded" }]);
    expect(runs.some((r) => r.needsAttention)).toBe(false);
  });

  it("flags a task its machine hasn't started 15 minutes after the board caught up with it, and not before", async () => {
    const { board, machine, first, boardPass, sync, clock } = await setup();
    // The hold is stamped by the board's own clock.
    clock.now = new Date();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    await boardPass();
    // The machine's Sail never gets to it.
    await sync();
    clock.now = new Date(clock.now.getTime() + 14 * 60_000);
    await sync();
    expect(board.services.tasks.summary(first.id).attentionRequest).toBeNull();

    clock.now = new Date(clock.now.getTime() + 2 * 60_000);
    await sync();
    // Raised on the machine, which orders the task's changes; the next round brings it back.
    await sync();
    expect(board.services.tasks.summary(first.id).attentionRequest?.message).toMatch(
      /^engine hasn't started #1 15 minutes after taking it/,
    );
  });

  it("gives a held task that only now can start the full wait before flagging it", async () => {
    const { board, machine, first, second, sync, clock } = await setup();
    clock.now = new Date();
    // The second waits on the machine for the first, which the board keeps.
    await board.integrations.fleetSync.handOver(second.id, machine.id, "user");
    await sync();
    clock.now = new Date(clock.now.getTime() + 30 * 60_000);
    await sync();

    board.services.tasks.move(first.id, { status: "done" }, "user");
    await sync();
    await sync();
    expect(board.services.tasks.summary(second.id).attentionRequest).toBeNull();

    clock.now = new Date(clock.now.getTime() + 16 * 60_000);
    await sync();
    await sync();
    expect(board.services.tasks.summary(second.id).attentionRequest?.message).toMatch(/hasn't started #2/);
  });

  it("doesn't flag a task while the machine's one slot is taken by an agent still working in a T3 thread", async () => {
    const { board, runner, project, machine, first, sync, clock } = await setup();
    clock.now = new Date();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    // On the machine: its Start planned started the first in T3. The run ended once the thread was up, and the agent
    // works on, on one long step: the thread's snapshot doesn't change, so the machine sends nothing more about it.
    const threadUrl = runner.services.links.add(
      first.id,
      {
        t3Thread: {
          environmentId: "env-1",
          threadId: "thread-1",
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "sail",
    ).url;
    const recorded = runner.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${first.id}:machine`, summary: "start", taskId: first.id },
      dryRun: false,
    })!;
    runner.services.sail.start(recorded.id);
    runner.services.sail.update(recorded.id, { runner: "t3", threadUrl });
    runner.services.sail.finish(recorded.id, {});
    const link = runner.services.tasks.detail(first.id).links.find((l) => l.kind === "t3_thread")!;
    runner.services.links.setSnapshot(link.id, {
      title: "T",
      status: "working",
      lastActivityAt: new Date().toISOString(),
    });
    runner.services.tasks.move(first.id, { status: "in_progress" }, "claude");
    await sync();
    expect(board.services.sail.runsForTask(first.id).find((r) => r.machine)).toMatchObject({ runner: "t3" });
    expect(board.services.tasks.detail(first.id).links.find((l) => l.kind === "t3_thread")?.snapshot?.status).toBe(
      "working",
    );

    const next = board.services.tasks.create({
      projectId: project.id,
      title: "Next",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    board.services.tasks.move(next.id, { status: "planned" }, "user");
    board.services.tasks.update(next.id, { sail: true }, "user");
    await board.integrations.fleetSync.handOver(next.id, machine.id, "user");
    await sync();
    // Well past the ten minutes a snapshot counts without being seen again, and the fifteen of the check.
    for (let minutes = 0; minutes < 40; minutes += 5) {
      clock.now = new Date(clock.now.getTime() + 5 * 60_000);
      await sync();
    }
    expect(board.services.tasks.summary(next.id).attentionRequest).toBeNull();
  });

  it("sees on the machine that a T3 thread it started is still at work: Start planned's slot and Review PRs' wait", async () => {
    const { runner, machine, board, first } = await setup();
    await board.integrations.fleetSync.handOver(first.id, machine.id, "user");
    // The machine's Start planned started it in its own T3 Code; the run ended once the thread was up.
    const threadUrl = runner.services.links.add(
      first.id,
      {
        t3Thread: { environmentId: "env-1", threadId: "thread-1", machine: { id: runner.instanceId, name: "engine" } },
      },
      "sail",
    ).url;
    const recorded = runner.services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${first.id}:machine`, summary: "start", taskId: first.id },
      dryRun: false,
    })!;
    runner.services.sail.start(recorded.id);
    runner.services.sail.update(recorded.id, { runner: "t3", threadUrl });
    runner.services.sail.finish(recorded.id, {});
    runner.services.tasks.move(first.id, { status: "in_progress" }, "claude");
    const now = () => Date.now() + 1_000;
    const at = () => runner.services.tasks.summary(first.id);
    const runs = () => runner.services.sail.runsForTask(first.id);
    // Its own poll of its T3 Code reads the thread at work, after the run ended.
    const link = at().links.find((l) => l.kind === "t3_thread")!;
    runner.services.links.setSnapshot(link.id, { title: "T", status: "working" });
    // The machine's own run, not a board's: it takes this machine's room.
    expect(runs()[0]).toMatchObject({ runner: "t3", machine: null });
    expect(workingAgents(runner.services, new Date(now()))).toBe(1);
    const review = { task: at(), autoReview: false, runs: runs(), headSince: now() - 10 * 60_000, now: now() };
    expect(prWaitsForAgent(review)).toBe(true);

    // Once the thread is idle, the slot frees and Review PRs goes ahead.
    runner.services.links.setSnapshot(link.id, { title: "T", status: "idle" });
    expect(workingAgents(runner.services, new Date(now()))).toBe(0);
    expect(prWaitsForAgent({ ...review, task: at() })).toBe(false);
  });

  it("doesn't flag a task the machine's quiet hours hold back", async () => {
    const { board, machine, first, boardPass, sync, clock } = await setup();
    clock.now = new Date();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    await boardPass();
    const hhmm = (minutesFromNow: number) => {
      const at = new Date(clock.now.getTime() + minutesFromNow * 60_000);
      return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    };
    board.services.sail.setMachineLimits(machine.id, {
      quietHours: { enabled: true, start: hhmm(-60), end: hhmm(120) },
    });
    await sync();
    clock.now = new Date(clock.now.getTime() + 30 * 60_000);
    await sync();
    await sync();
    expect(board.services.tasks.summary(first.id).attentionRequest).toBeNull();
  });

  it("sends the start to a machine that doesn't run Sail, under the board's own key", async () => {
    const { board, machine, first, onBoard, boardPass, machineRuns } = await setup();
    machineRuns.sail = false;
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

  it("starts the task here after it was pulled back before the machine started it", async () => {
    const { board, machine, first, onBoard, boardPass } = await setup();
    board.services.tasks.setRunOn(first.id, machine.id, "user");
    await boardPass();
    expect(onBoard).toEqual([]);
    await board.integrations.fleetSync.pullBack(first.id, {}, "user");
    await boardPass();
    expect(onBoard.map((r) => r.run.taskId)).toEqual([first.id]);
  });
});
