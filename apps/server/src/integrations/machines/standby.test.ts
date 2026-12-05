import { AUTOPILOT_ORCHESTRATE, AUTOPILOT_TASK_SESSIONS } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATE_BOARD_TOOLS, orchestrate, orchestrateState } from "../../autopilot/automations/orchestrate.ts";
import { createAutopilotEngine } from "../../autopilot/engine.ts";
import { boardPlacement, runnerPlacement } from "../../autopilot/placement.ts";
import type { RunnerRequest, RunnerResult } from "../../autopilot/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Orchestrate on a machine while the board is away (docs/features/remote-machines.md#orchestrate-while-the-board-is-away):
// the machine looks over the tasks it holds once the board hasn't polled for three of the project's intervals, stands
// down when the board polls again, and the board reads what it left as a note.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const NOTE = "Answer the review threads and push.";

type Agent = (request: RunnerRequest) => Promise<RunnerResult>;

/** An agent that answers at once with a summary and the handover it is given. */
const answering =
  (handover: string): Agent =>
  () =>
    Promise.resolve({ runner: "headless", result: null, output: { summary: "Looked", handover } });

async function setup() {
  const pair = await createBoardAndRunner({ remotes: { "/work/app": "git@github.com:acme/app.git" } });
  stops.push(pair.stop);
  const { board, runner, machine, clock, sync } = pair;
  // Midday, so a slot never straddles local midnight; what reads the time outside the services goes by it too.
  clock.now = new Date(2026, 0, 5, 12, 0);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock.now);
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
    vi.setSystemTime(clock.now);
  };

  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  board.services.autopilot.setScope("project", project.id, AUTOPILOT_ORCHESTRATE, {
    mode: "on",
    config: { everyMinutes: 30 },
  });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const task = board.services.tasks.create({ projectId: project.id, title: "Stalled", plan });
  board.services.tasks.move(task.id, { status: "in_progress" }, "agent");
  await board.integrations.machineSync.handOver(task.id, machine.id, "user");
  // The board's Autopilot config reaches the machine, Orchestrate's switch with it.
  await sync();

  const onRunner: RunnerRequest[] = [];
  const onBoard: RunnerRequest[] = [];
  const agents: { runner: Agent; board: Agent } = {
    runner: answering("standby: asked for a session on the stalled task"),
    board: answering("board: watching the stalled task"),
  };
  const runnerEngine = createAutopilotEngine({
    services: () => runner.services,
    bus: runner.bus,
    runner: {
      start: (request) => {
        onRunner.push(request);
        return request.run.automation === AUTOPILOT_ORCHESTRATE
          ? agents.runner(request)
          : Promise.resolve({ runner: "headless", result: "Done" });
      },
    },
    placement: runnerPlacement(() => runner.services, runner.instanceId, runner.integrations.runnerHost.bridge),
    reminders: false,
    now: () => clock.now,
    log: { warn: () => {} },
  });
  const boardEngine = createAutopilotEngine({
    services: () => board.services,
    bus: board.bus,
    runner: {
      start: (request) => {
        onBoard.push(request);
        return agents.board(request);
      },
    },
    placement: boardPlacement(
      () => board.services,
      (id) => board.integrations.machines.can(id, "autopilot"),
    ),
    now: () => clock.now,
    log: { warn: () => {} },
  });
  stops.push(
    () => runnerEngine.stop(),
    () => boardEngine.stop(),
  );
  const runnerPass = async () => {
    await runnerEngine.pass();
    await runnerEngine.idle();
  };
  const boardPass = async () => {
    await boardEngine.pass();
    await boardEngine.idle();
  };
  const looks = (started: RunnerRequest[]) => started.filter((r) => r.run.automation === AUTOPILOT_ORCHESTRATE);
  return { ...pair, project, task, agents, onRunner, onBoard, runnerEngine, runnerPass, boardPass, later, looks };
}

describe("Orchestrate on a machine while the board is away", () => {
  it("stands in once the board hasn't polled for three intervals, with the tools that work there", async () => {
    const { runner, task, onRunner, runnerPass, later, looks, sync } = await setup();
    await runnerPass();
    expect(looks(onRunner)).toEqual([]);

    // Two intervals without a poll: a board between looks, or one asleep a short while.
    later(60 * MINUTE);
    await runnerPass();
    expect(looks(onRunner)).toEqual([]);

    later(31 * MINUTE);
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(1);
    const request = looks(onRunner)[0]!;
    const runnerProject = runner.services.tasks.summary(task.id).projectId;
    expect(request.run).toMatchObject({ taskId: null, projectId: runnerProject });
    // A key of its own, apart from the board's slots, which reach the board in the board's ids.
    expect(request.run.dedupeKey).toMatch(new RegExp(`^orchestrate:${runnerProject}:standby:`));
    // The board's set: the two board-only tools in it refuse on a runner, as on its /mcp.
    expect(request.runTools?.board).toMatchObject({ tools: ORCHESTRATE_BOARD_TOOLS, projectId: runnerProject });
    expect(request.runTools?.host).toEqual({ projectId: runnerProject });
    expect(request.prompt).toContain("You are standing in for the board.");
    expect(request.prompt).toContain("You run on engine");
    expect(request.prompt).toContain("You see only the tasks this machine holds");
    expect(request.signal).toBeInstanceOf(AbortSignal);

    // Once per slot, as the board's Orchestrate.
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(1);

    // The board polls: from then on Orchestrate is the board's again, its check included, so nothing on the machine
    // asks the user about a task the board looks after.
    const placement = runnerPlacement(() => runner.services, runner.instanceId, runner.integrations.runnerHost.bridge);
    expect(placement.runsHere(orchestrate)).toBe(true);
    await sync();
    expect(request.signal?.aborted).toBe(true);
    expect(placement.runsHere(orchestrate)).toBe(false);
    later(90 * MINUTE);
    runner.services.tasks.addNote(task.id, "still going", "claude");
    await sync();
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(1);
  });

  it("stands down when the board polls mid-run, and the board's first look waits an interval", async () => {
    const { board, machine, project, agents, onRunner, onBoard, runnerEngine, later, looks, sync, boardPass } =
      await setup();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    agents.runner = (request) =>
      new Promise((_resolve, reject) => {
        started();
        request.signal?.addEventListener("abort", () => reject(request.signal!.reason as Error), { once: true });
      });
    later(91 * MINUTE);
    await runnerEngine.pass();
    await running;

    await sync();
    await runnerEngine.idle();
    expect(looks(onRunner)).toHaveLength(1);
    // Skipped, not failed: standing down counts toward no auto-pause and raises nothing.
    await sync();
    const kept = board.services.autopilot.automationRunsForProject(AUTOPILOT_ORCHESTRATE, project.id);
    expect(kept).toMatchObject([
      {
        status: "skipped",
        summary: "Stood down in App: the board is back",
        machine: { id: machine.id, name: "engine" },
        projectId: project.id,
      },
    ]);
    expect(kept[0]!.dedupeKey).toMatch(new RegExp(`^orchestrate:${project.id}:standby:`));
    expect(board.services.autopilot.isAutoPaused(AUTOPILOT_ORCHESTRATE, project.id)).toBe(false);

    // Back right after the machine looked: the board waits out an interval.
    await boardPass();
    expect(looks(onBoard)).toEqual([]);
    later(31 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
    // The run that stood down left no handover.
    expect(looks(onBoard)[0]!.prompt).not.toContain("<machine-handover");
  });

  it("reads a standby's handover as a note, never as the board's own handover or state", async () => {
    const { board, runner, task, project, onBoard, onRunner, runnerPass, boardPass, later, looks, sync } =
      await setup();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
    const own = orchestrateState(board.services, project.id, new Date()).lastRun;

    later(91 * MINUTE);
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(1);
    // The standby's own handover is its own: none yet, the board's isn't sent to it.
    expect(looks(onRunner)[0]!.prompt).toContain("There is no handover");
    await sync();

    // The board is back in the next slot, less than an interval after the standby's look: it waits out the interval,
    // then runs that slot.
    later(29 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
    later(2 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(2);
    expect(looks(onBoard)[1]!.run.dedupeKey).toMatch(/T14:00:00$/);
    const prompt = looks(onBoard)[1]!.prompt;
    expect(prompt).toContain('<machine-handover machine="engine"');
    expect(prompt).toContain("standby: asked for a session on the stalled task");
    // Its own handover is still the board's last one.
    expect(prompt).toContain("<handover>\nboard: watching the stalled task\n</handover>");
    // What the board shows as Orchestrate's last run is its own.
    expect(orchestrateState(board.services, project.id, new Date()).lastRun?.id).not.toBe(own?.id);
    expect(orchestrateState(board.services, project.id, new Date()).lastRun?.machine).toBeNull();

    // Read once: the board's next look goes by its own handover only.
    later(30 * MINUTE);
    runner.services.tasks.addNote(task.id, "Pushed a fix for the failing test.", "claude");
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(3);
    expect(looks(onBoard)[2]!.prompt).not.toContain("<machine-handover");
  });

  it("runs a session the standby asked for once, and the board doesn't ask again for it", async () => {
    const { board, runner, project, task, onRunner, runnerPass, later, sync } = await setup();
    later(91 * MINUTE);
    const runnerProject = runner.services.tasks.summary(task.id).projectId;
    // What the standby's start_task_session does on the machine.
    runner.services.taskSessions.request({ taskId: task.id, note: NOTE, actor: "autopilot", projectId: runnerProject });
    await runnerPass();
    const sessions = () => onRunner.filter((r) => r.run.automation === AUTOPILOT_TASK_SESSIONS);
    expect(sessions()).toHaveLength(1);

    // The board, back, asks too: the machine, which holds the task, refuses a second session within the hour, and the
    // board forgets its request.
    await sync();
    const asked = board.services.taskSessions.request({
      taskId: task.id,
      note: NOTE,
      actor: "autopilot",
      projectId: project.id,
    });
    await sync();
    expect(runner.services.taskSessions.get(asked.id)).toBeNull();
    expect(board.services.taskSessions.get(asked.id)).toBeNull();
    await runnerPass();
    expect(sessions()).toHaveLength(1);
  });

  it("keeps a standby's handover for the board's next look that succeeds", async () => {
    const { agents, onBoard, onRunner, runnerPass, boardPass, later, looks, sync } = await setup();
    later(91 * MINUTE);
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(1);
    await sync();
    agents.board = () => Promise.reject(new Error("The agent hit its budget"));
    later(31 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
    expect(looks(onBoard)[0]!.prompt).toContain("standby: asked for a session on the stalled task");

    // The failed look read nothing it could pass on: the next one still gets the note.
    agents.board = answering("board: back on it");
    later(30 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(2);
    expect(looks(onBoard)[1]!.prompt).toContain("standby: asked for a session on the stalled task");
  });

  it("holds the board's look for a standby run it last saw going only within that run's timeout", async () => {
    const { board, machine, project, onBoard, boardPass, later, looks } = await setup();
    board.services.autopilot.setScope("project", project.id, AUTOPILOT_ORCHESTRATE, {
      mode: "on",
      config: { everyMinutes: 30, timeoutMinutes: 60 },
    });
    // The machine's log said its standby was looking, then the machine dropped off before saying it stopped.
    const at = new Date(Date.now()).toISOString();
    board.services.autopilot.keepFromMachine(
      {
        id: "standby-run",
        automation: AUTOPILOT_ORCHESTRATE,
        taskId: null,
        projectId: project.id,
        dedupeKey: `orchestrate:${project.id}:standby:x`,
        status: "running",
        summary: "look over App",
        dryRun: false,
        runner: "headless",
        sessionId: null,
        threadUrl: null,
        worktreePath: null,
        costUsd: null,
        detail: null,
        exitCode: null,
        error: null,
        deferred: null,
        needsAttention: false,
        dismissedAt: null,
        output: null,
        model: null,
        createdAt: at,
        startedAt: at,
        finishedAt: null,
        updatedAt: at,
        machine: null,
      },
      { id: machine.id, name: "engine" },
    );
    await boardPass();
    expect(looks(onBoard)).toEqual([]);
    expect(orchestrateState(board.services, project.id, new Date()).running).toBe(false);

    later(59 * MINUTE);
    await boardPass();
    expect(looks(onBoard)).toEqual([]);
    // Past Orchestrate's timeout, the run counts for nothing: the board looks after the project again.
    later(2 * MINUTE);
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
  });

  it("stops after failing three times in a row this time away, and doesn't pause the board's own Orchestrate", async () => {
    const { board, project, agents, onRunner, onBoard, runnerPass, boardPass, later, looks, sync } = await setup();
    agents.runner = () => Promise.reject(new Error("Claude Code isn't logged in on engine"));
    later(91 * MINUTE);
    for (let i = 0; i < 3; i++) {
      await runnerPass();
      later(30 * MINUTE);
    }
    expect(looks(onRunner)).toHaveLength(3);
    // Nothing on the machine pauses it, and the board can't while it is away: the standby stops itself.
    await runnerPass();
    later(30 * MINUTE);
    await runnerPass();
    expect(looks(onRunner)).toHaveLength(3);

    // The board, back, keeps its Orchestrate on: the failures were the machine's.
    await sync();
    expect(
      board.services.autopilot
        .automationRunsForProject(AUTOPILOT_ORCHESTRATE, project.id)
        .filter((r) => r.status === "failed" && r.machine),
    ).toHaveLength(3);
    expect(board.services.autopilot.isAutoPaused(AUTOPILOT_ORCHESTRATE, project.id)).toBe(false);
    later(31 * MINUTE);
    await sync();
    await boardPass();
    expect(looks(onBoard)).toHaveLength(1);
  });
});
