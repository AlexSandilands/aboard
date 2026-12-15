import { ANY_MACHINE, SAIL_START_PLANNED, type MachinePick } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { MachineWaitError, RunAbandonedError, type Runner, type RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { createSailEngine } from "../../sail/engine.ts";
import { boardPlacement, cloudPlacement } from "../../sail/placement.ts";
import { askGoAheadFirst } from "./goAhead.ts";
import { pickFor } from "./picking.ts";
import { canTakeNow, handOverAtStart, handOverFirst } from "./startOn.ts";

// A task on Any machine on a cloud board (docs/features/fleet.md#any-machine, ADR 0039): the board picks the machine as
// Start planned starts it, and the machine asks for the go-ahead before it first starts anything on it.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

/** The machine's processes: a login shell that finds tmux and claude, and tmux that starts what it is asked to. */
function machineProcesses() {
  const started: string[] = [];
  const run = (file: string, args: readonly string[]) => {
    if (file === "sh")
      return Promise.resolve({ code: 0, stdout: "tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude", stderr: "" });
    if (args.includes("new-session")) started.push(args[args.indexOf("-s") + 1]!);
    if (args.includes("has-session")) return Promise.resolve({ code: 1, stdout: "", stderr: "no session" });
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  return { started, run };
}

async function setup() {
  const processes = machineProcesses();
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    // Signed in to Claude, so an agent can start there.
    runner: {
      detachedSessions: { platform: "linux", run: processes.run },
      runnerHost: {
        logins: {
          find: (command: string) => `/usr/bin/${command}`,
          run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
        },
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine, setUpFor } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN }));
  asOwner(() => board.services.tasks.setRunOn(task.id, ANY_MACHINE, "user"));
  const pick = (taskId: string): MachinePick =>
    pickFor(board.services, board.integrations.fleet, taskId, pair.clock.now);
  let keys = 0;
  const start = (pickWith: (taskId: string) => MachinePick = pick) => {
    const s = board.services;
    const recorded = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${task.id}:${(keys += 1)}`, summary: "start", taskId: task.id },
      dryRun: false,
    })!;
    return handOverAtStart(s, board.integrations.fleetSync, { run: s.sail.start(recorded.id) }, () => true, pickWith);
  };
  /** The machine asks its board, and the board's next round carries the question and its answer. */
  const askGoAhead = async () => {
    const answer = pair.runner.integrations.runnerHost.bridge.request("goAhead", { taskId: task.id });
    await pair.sync();
    return answer;
  };
  /** A CLI session the user starts on the task from the hand-off window. */
  const startSession = () =>
    asOwner(() =>
      board.integrations.startSession(
        task.id,
        { harness: "claude-code", mode: "work", prompt: "Do the work", model: null, workspace: { mode: "current" } },
        "user",
      ),
    );
  return { ...pair, project, task, pick, start, askGoAhead, startSession, processes };
}

describe("Any machine on a cloud board", () => {
  it("picks the machine as Start planned starts the task, and the machine asks before it first starts it", async () => {
    const { board, runner, machine, task, start, askGoAhead } = await setup();
    expect(await start()).toMatchObject({ machineId: machine.id, sail: true });
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    // The pick isn't the task's machine: the next time it is picked again.
    expect(board.services.tasks.summary(task.id).runOn).toBe(ANY_MACHINE);
    expect(board.services.machinePicks.standing(task.id)).toMatchObject({ machineId: machine.id, goAheadAt: null });
    expect(runner.services.workingCopies.asksGoAhead(task.id)).toBe(true);

    expect(await askGoAhead()).toEqual({ given: true });
    expect(board.services.machinePicks.standing(task.id)?.goAheadAt).not.toBeNull();
    // Asked again (an answer lost on the way), the same.
    expect(await askGoAhead()).toEqual({ given: true });
    const logged = board.db
      .prepare("SELECT count(*) AS n FROM logbook_entries WHERE task_id = ? AND type = 'machine_go_ahead'")
      .get(task.id) as { n: number };
    expect(logged.n).toBe(1);
  });

  it("refuses the go-ahead once the board took the task back, and the machine starts nothing", async () => {
    const { board, task, start, askGoAhead } = await setup();
    await start();
    asOwner(() => board.services.holds.forceRelease(task.id, "user"));
    expect(await askGoAhead()).toMatchObject({ given: false, why: expect.any(String) });
  });

  it("gives a machine no more tasks than it has room for in one pass of Start planned", async () => {
    const { board, machine, project, task } = await setup();
    const s = board.services;
    const { fleet, fleetSync } = board.integrations;
    const other = asOwner(() => s.tasks.create({ projectId: project.id, title: "And this", plan: PLAN }));
    asOwner(() => s.tasks.setRunOn(other.id, ANY_MACHINE, "user"));
    for (const t of [task, other]) asOwner(() => s.tasks.update(t.id, { sail: true }, "user"));
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    const pick = (taskId: string, roomOf?: (machineId: string) => number) =>
      pickFor(s, fleet, taskId, new Date(), roomOf);
    const sail = createSailEngine({
      services: () => s,
      bus: board.bus,
      runner: handOverFirst(
        { services: () => s, sync: fleetSync, runsSail: () => true, pick },
        { start: () => Promise.reject(new Error("nothing starts here")) },
      ),
      placement: cloudPlacement(
        boardPlacement(
          () => s,
          () => true,
        ),
        (taskId) => canTakeNow(s, fleet, taskId),
        { services: () => s, pick, takesWork: () => true },
      ),
      log: { warn: () => {} },
    });
    const pass = async () => {
      await sail.pass();
      await sail.idle();
    };
    await pass();
    const held = [task, other].filter((t) => s.holds.get(t.id));
    expect(held.length).toBe(1);
    // The other waits for room, its attempt unspent: it was never a candidate.
    const waiting = [task, other].find((t) => !s.holds.get(t.id))!;
    expect(s.sail.runsForTask(waiting.id)).toEqual([]);
    await pass();
    expect(s.holds.get(waiting.id)).toBeNull();
  });

  it("leaves the task waiting, the attempt not spent, when no machine can take it", async () => {
    const { board, task, start } = await setup();
    const none: MachinePick = { machineId: null, reason: "no machine has room", skipped: [] };
    await expect(start(() => none)).rejects.toBeInstanceOf(MachineWaitError);
    expect(board.services.holds.get(task.id)).toBeNull();
    expect(board.services.machinePicks.standing(task.id)).toBeNull();
  });

  it("picks again when the hand-over to the picked machine fails", async () => {
    const { board, machine, task, link, start } = await setup();
    const picked: MachinePick = { machineId: machine.id, name: machine.name, reason: "it has room", runnersUp: [] };
    await link(false);
    await expect(start(() => picked)).rejects.toThrow(/couldn't take it.*the board picks again/);
    expect(board.services.holds.get(task.id)).toBeNull();
    expect(board.services.machinePicks.standing(task.id)).toBeNull();
  });
});

describe("Any machine when the user starts a session", () => {
  it("picks the machine as the session starts, and the user's own start is its go-ahead", async () => {
    const { board, runner, machine, task, startSession, processes } = await setup();
    // The launch window shows the machine the session would go to; nothing is picked until it starts.
    const options = await asOwner(() => board.integrations.sessionLaunchOptions(task.id));
    expect(options.machine).toEqual({ name: machine.name });
    expect(board.integrations.machinePickNow(task.id)).toMatchObject({
      machineId: machine.id,
      reason: expect.any(String),
    });
    expect(board.services.machinePicks.standing(task.id)).toBeNull();
    const result = await startSession();
    expect(result).toMatchObject({ launched: true, detached: { machine: machine.name } });
    expect(processes.started.length).toBe(1);
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(board.services.machinePicks.standing(task.id)?.goAheadAt).not.toBeNull();
    expect(runner.services.workingCopies.asksGoAhead(task.id)).toBe(false);
  });

  it("says why when no machine can take the task, and hands nothing over", async () => {
    const { board, task, link, startSession, processes } = await setup();
    await link(false);
    await expect(startSession()).rejects.toThrow(/No machine can take #\d+ now: .*offline/);
    expect(board.integrations.machinePickNow(task.id)).toMatchObject({ machineId: null });
    expect(processes.started).toEqual([]);
    expect(board.services.holds.get(task.id)).toBeNull();
    expect(board.services.machinePicks.get(task.id)).toBeNull();
  });
});

describe("the machine's go-ahead before its first start", () => {
  const request = { run: { taskId: "t1" } } as RunnerRequest;
  const fakes = (asks: boolean) => {
    const state = { asks, ran: 0 };
    const services = () =>
      ({
        workingCopies: { asksGoAhead: () => state.asks, goAheadGiven: () => void (state.asks = false) },
      }) as never;
    const next: Runner = {
      start: () => {
        state.ran += 1;
        return Promise.resolve({ runner: "headless" } as never);
      },
    };
    return { state, services, next };
  };

  it("asks once, then starts without asking", async () => {
    const { state, services, next } = fakes(true);
    let asked = 0;
    const runner = askGoAheadFirst({ services, ask: () => Promise.resolve({ given: (asked += 1) > 0 }) }, next);
    await runner.start(request);
    await runner.start(request);
    expect(asked).toBe(1);
    expect(state.ran).toBe(2);
  });

  it("starts nothing when the board says no, and waits when it can't be reached", async () => {
    const no = fakes(true);
    await expect(
      askGoAheadFirst(
        { services: no.services, ask: () => Promise.resolve({ given: false, why: "picked again" }) },
        no.next,
      ).start(request),
    ).rejects.toEqual(new RunAbandonedError("picked again"));
    const away = fakes(true);
    await expect(
      askGoAheadFirst({ services: away.services, ask: () => Promise.reject(new Error("away")) }, away.next).start(
        request,
      ),
    ).rejects.toBeInstanceOf(MachineWaitError);
    expect(no.state.ran + away.state.ran).toBe(0);
    expect(away.state.asks).toBe(true);
  });

  it("asks nothing of a task the machine wasn't picked for", async () => {
    const { state, services, next } = fakes(false);
    await askGoAheadFirst({ services, ask: () => Promise.reject(new Error("asked")) }, next).start(request);
    expect(state.ran).toBe(1);
  });
});
