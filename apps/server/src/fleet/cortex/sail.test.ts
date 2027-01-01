import { SAIL_START_PLANNED } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createSailEngine } from "../../sail/engine.ts";
import { cloudPlacement } from "../../sail/placement.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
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
  it("gets Pause Sail and its own limits once it is reached, and again after it lost them", async () => {
    const { board, runner, machine, sync, link } = await setup();
    const { sail } = board.services;
    const there = runner.services.sail;
    const shown = () => board.integrations.sailSync.machines()[0]!;
    await sync();
    await link(false);
    sail.setMachineLimits(machine.id, { maxConcurrent: 3 });
    sail.setPaused(true);
    expect(shown()).toMatchObject({ pauseDelivered: false, ownLimits: ["maxConcurrent"] });

    await link(true);
    await sync();
    expect([there.status().paused, there.engine().maxConcurrent]).toEqual([true, 3]);
    expect(sail.engine().maxConcurrent).toBe(5);
    expect(shown()).toMatchObject({ synced: true, pauseDelivered: true });

    // Its database was replaced: it runs nothing held back any more, and says it has nothing of the board's.
    there.setPaused(false);
    board.integrations.sailSync.observe(machine.id, { revision: null, paused: false });
    expect(shown()).toMatchObject({ synced: false, pauseDelivered: null });
    await board.integrations.sailSync.sync(machine.id);
    expect([there.status().paused, there.engine().maxConcurrent]).toEqual([true, 3]);
    expect(shown()).toMatchObject({ synced: true, pauseDelivered: true });
  });
});
