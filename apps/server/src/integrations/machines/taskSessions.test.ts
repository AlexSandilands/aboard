import { AUTOPILOT_ORCHESTRATE, AUTOPILOT_TASK_SESSIONS } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAutopilotEngine } from "../../autopilot/engine.ts";
import { boardPlacement, runnerPlacement } from "../../autopilot/placement.ts";
import type { Runner, RunnerRequest } from "../../autopilot/types.ts";
import { taskSessionKey } from "../../services/taskSessions.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Orchestrate's start_task_session on a task a connected machine holds (docs/features/autopilot.md#task-sessions): the
// board passes the request to the machine as a held edit, and the machine's own Task sessions runs it, once, under
// the id the board gave it.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const HOUR = 60 * 60_000;
const NOTE = "Answer the review threads and push.";
const ASKED = `Orchestrate asked for a new agent session on this task:\n\n${NOTE}`;

/** An agent that records what it was asked to run and ends at once; or fails, when told to. */
const agent = (started: RunnerRequest[], fail = { next: false }): Runner => ({
  start(request) {
    started.push(request);
    if (fail.next) {
      fail.next = false;
      return Promise.reject(new Error("The agent couldn't start"));
    }
    return Promise.resolve({ runner: "headless", result: "Done" });
  },
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner({ remotes: { "/work/app": "git@github.com:acme/app.git" }, ...options });
  stops.push(pair.stop);
  const { board, runner, machine, clock } = pair;
  // What reads the time outside the services (a retry's age) goes by the pair's clock too.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock.now);
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  // A long slot, so Orchestrate's own look-over doesn't get in the way.
  board.services.autopilot.setScope("project", project.id, AUTOPILOT_ORCHESTRATE, {
    mode: "on",
    config: { everyMinutes: 1440 },
  });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const task = board.services.tasks.create({ projectId: project.id, title: "Stalled", plan });
  board.services.tasks.move(task.id, { status: "in_progress" }, "agent");
  await board.integrations.machineSync.handOver(task.id, machine.id, "user");

  const onRunner: RunnerRequest[] = [];
  const onBoard: RunnerRequest[] = [];
  /** Set to make the machine's next agent fail. */
  const fail = { next: false };
  const runnerEngine = createAutopilotEngine({
    services: () => runner.services,
    bus: runner.bus,
    runner: agent(onRunner, fail),
    placement: runnerPlacement(() => runner.services, runner.instanceId),
    reminders: false,
    now: () => clock.now,
    log: { warn: () => {} },
  });
  const boardEngine = createAutopilotEngine({
    services: () => board.services,
    bus: board.bus,
    runner: agent(onBoard),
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
  const ask = () =>
    board.services.taskSessions.request({ taskId: task.id, note: NOTE, actor: "autopilot", projectId: project.id });
  const sessions = (started: RunnerRequest[]) => started.filter((r) => r.run.automation === AUTOPILOT_TASK_SESSIONS);
  const notes = () =>
    board.services.tasks
      .detail(task.id)
      .events.filter((e) => e.type === "note")
      .map((e) => String(e.payload.text));
  return { ...pair, project, task, onRunner, onBoard, fail, runnerPass, boardPass, ask, sessions, notes };
}

describe("Task sessions on a machine", () => {
  it("passes the request to the machine, which runs exactly one session under the board's id", async () => {
    const {
      board,
      runner,
      machine,
      project,
      task,
      onRunner,
      onBoard,
      runnerPass,
      boardPass,
      ask,
      sync,
      sessions,
      notes,
    } = await setup();
    const request = ask();
    expect(request).toMatchObject({ passedTo: machine.id, runId: null, droppedAt: null });
    // Closed on the board: its Task sessions never takes it up.
    expect(board.services.taskSessions.open()).toEqual([]);
    expect(board.services.holds.pendingEdits(machine.id)).toMatchObject([
      { op: "taskSessions.request", ids: [request.id] },
    ]);

    await sync();
    const copy = runner.services.taskSessions.get(request.id)!;
    const runnerProject = runner.services.tasks.summary(task.id).projectId;
    // The machine's copy is in its own project, with the board's time.
    expect(runnerProject).not.toBe(project.id);
    expect(copy).toMatchObject({ projectId: runnerProject, createdAt: request.createdAt, passedTo: null });

    await boardPass();
    expect(sessions(onBoard)).toEqual([]);
    await runnerPass();
    expect(sessions(onRunner).map((r) => r.run.dedupeKey)).toEqual([taskSessionKey(request.id)]);
    // On the runner the user's Orchestrate settings pick, with the provider Settings → Agents gives task runs.
    expect(sessions(onRunner)[0]).toMatchObject({
      operation: "taskRun",
      options: { runner: "auto" },
      run: { taskId: task.id },
    });
    expect(sessions(onRunner)[0]!.prompt).toContain(NOTE);
    await runnerPass();
    expect(sessions(onRunner)).toHaveLength(1);

    await sync();
    await boardPass();
    expect(sessions(onBoard)).toEqual([]);
    // The run comes back on the machine, and the note shows once.
    expect(
      board.services.autopilot.runsForTask(task.id).filter((r) => r.automation === AUTOPILOT_TASK_SESSIONS),
    ).toMatchObject([
      { dedupeKey: taskSessionKey(request.id), status: "succeeded", machine: { id: machine.id, name: "engine" } },
    ]);
    expect(notes().filter((text) => text === ASKED)).toHaveLength(1);

    // One session per task per hour, on both sides.
    expect(() => ask()).toThrow(/already asked for/);
    expect(() =>
      runner.services.taskSessions.request({
        taskId: task.id,
        note: NOTE,
        actor: "autopilot",
        projectId: runnerProject,
      }),
    ).toThrow(/already asked for/);
  });

  it("refuses up front when the machine's version can't start the sessions", async () => {
    const { board, machine, net, link, ask, task, notes } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      return Response.json({
        ...descriptor,
        capabilities: descriptor.capabilities.filter((c) => c !== "taskSessions"),
      });
    };
    await link(true);
    expect(() => ask()).toThrow(/held by engine, whose version can't start the sessions/);
    expect(board.services.holds.pendingEdits(machine.id)).toEqual([]);
    expect(board.services.tasks.summary(task.id).status).toBe("in_progress");
    expect(notes()).not.toContain(ASKED);
  });

  it("leaves a request on the board when the machine doesn't run Autopilot, as before", async () => {
    const { board, machine, net, link, ask } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...descriptor, capabilities: descriptor.capabilities.filter((c) => c !== "autopilot") });
    };
    await link(true);
    const request = ask();
    // The board's Task sessions runs it, sending the job to the machine as for any of its runs.
    expect(request.passedTo).toBeNull();
    expect(board.services.taskSessions.open().map((r) => r.id)).toEqual([request.id]);
    expect(board.services.holds.pendingEdits(machine.id).map((e) => e.op)).toEqual(["tasks.addNote"]);
  });

  it("queues the request for a machine that is away, and drops it with a note when it comes back too late", async () => {
    const { board, runner, machine, task, link, clock, ask, sync, runnerPass, onRunner, sessions, notes } =
      await setup();
    await link(false);
    const request = ask();
    expect(board.services.holds.pendingEdits(machine.id)).toHaveLength(1);

    clock.now = new Date(clock.now.getTime() + 3 * HOUR);
    await link(true);
    await sync();
    expect(runner.services.taskSessions.get(request.id)).toMatchObject({
      droppedReason: "it reached this machine more than 2 hours after Orchestrate asked",
    });
    await runnerPass();
    expect(sessions(onRunner)).toEqual([]);
    await sync();
    expect(notes().filter((text) => text === ASKED)).toHaveLength(1);
    expect(notes()).toContain(
      "Autopilot dropped Orchestrate's request for a new session: it reached this machine more than 2 hours after " +
        "Orchestrate asked.",
    );
    expect(board.services.tasks.summary(task.id).status).toBe("in_progress");
  });

  it("forgets a request the machine refused, so it doesn't hold the hour on the board", async () => {
    const { board, runner, task, link, ask, sync, notes } = await setup();
    // The machine has moved on while the board couldn't see it.
    await link(false);
    runner.services.tasks.move(task.id, { status: "done" }, "claude");
    await link(true);
    const request = ask();
    await sync();
    expect(board.services.taskSessions.get(request.id)).toBeNull();
    expect(runner.services.taskSessions.get(request.id)).toBeNull();
    expect(board.services.tasks.summary(task.id).status).toBe("done");
    expect(board.services.tasks.detail(task.id).events.map((e) => e.type)).toContain("edit_refused");
    expect(notes()).not.toContain(ASKED);

    runner.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    await sync();
    expect(ask()).toMatchObject({ passedTo: expect.any(String) });
  });

  it("lets a session that failed on the machine be retried from the board, and the machine runs it again", async () => {
    const { board, task, fail, ask, sync, runnerPass, onRunner, sessions } = await setup();
    const request = ask();
    await sync();
    fail.next = true;
    await runnerPass();
    await sync();
    const failed = board.services.autopilot
      .runsForTask(task.id)
      .find((r) => r.dedupeKey === taskSessionKey(request.id))!;
    expect(failed).toMatchObject({ status: "failed", machine: { name: "engine" } });

    // Not refused as held by engine: the retry goes to the machine, whose copy of the request it runs again.
    board.services.autopilot.retry(failed.id, "orchestrator");
    await sync();
    await runnerPass();
    expect(sessions(onRunner).map((r) => r.run.dedupeKey)).toEqual([
      taskSessionKey(request.id),
      taskSessionKey(request.id),
    ]);
  });

  it("gives a passed request back to the board when the machine releases the task before running it", async () => {
    const { board, runner, task, ask, sync, boardPass, onBoard, sessions, notes } = await setup();
    // The machine has it, but no pass of its engine has run it.
    const request = ask();
    await sync();
    expect(runner.services.taskSessions.get(request.id)).toMatchObject({ droppedAt: null, runId: null });

    await board.integrations.machineSync.release(task.id, {}, "user");
    // Gone from the machine with its copy of the task (a copy kept as a reference drops it instead).
    expect(runner.services.taskSessions.open()).toEqual([]);
    expect(board.services.taskSessions.get(request.id)).toMatchObject({ passedTo: null, droppedAt: null });
    await boardPass();
    expect(sessions(onBoard).map((r) => r.run.dedupeKey)).toEqual([taskSessionKey(request.id)]);
    expect(notes().filter((text) => text === ASKED)).toHaveLength(1);
  });

  it("closes a passed request past its two hours without another note when the machine releases the task", async () => {
    const { board, task, clock, link, ask, sync, boardPass, onBoard, sessions, notes } = await setup();
    await link(false);
    const request = ask();
    clock.now = new Date(clock.now.getTime() + 3 * HOUR);
    await link(true);
    await sync();
    await board.integrations.machineSync.release(task.id, {}, "user");
    expect(board.services.taskSessions.get(request.id)).toMatchObject({
      droppedReason: "it waited too long on engine",
    });
    await boardPass();
    expect(sessions(onBoard)).toEqual([]);
    expect(notes().filter((text) => text.startsWith("Autopilot dropped Orchestrate's request"))).toHaveLength(1);
  });

  it("forgets a passed request with a note when the task is taken back by force before the machine had it", async () => {
    const { board, machine, task, link, ask, boardPass, onBoard, sessions, notes } = await setup();
    await link(false);
    const request = ask();
    expect(board.services.holds.pendingEdits(machine.id)).toHaveLength(1);

    await board.integrations.machineSync.release(task.id, { force: true }, "user");
    expect(board.services.taskSessions.get(request.id)).toBeNull();
    expect(notes()).toContain(
      "Autopilot dropped Orchestrate's request for a new session: the task came back from engine before its " +
        "session was known to start. Ask again if the task is still stalled.",
    );
    await boardPass();
    expect(sessions(onBoard)).toEqual([]);
    // The hour's rule doesn't hold the next ask, which the board now runs itself.
    expect(ask()).toMatchObject({ passedTo: null });
  });
});
