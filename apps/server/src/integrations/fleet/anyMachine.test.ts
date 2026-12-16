import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANY_MACHINE,
  FIRST_STORE,
  READING_STALE_AFTER_MS,
  SAIL_START_PLANNED,
  type MachineLoad,
  type MachinePick,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { MachineWaitError, RunAbandonedError, type Runner, type RunnerRequest } from "../../sail/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { createSailEngine } from "../../sail/engine.ts";
import { boardPlacement, cloudPlacement } from "../../sail/placement.ts";
import { machineRoom } from "../../sail/automations/startPlanned.ts";
import { askGoAheadFirst } from "./goAhead.ts";
import { pickFor, type PickFleet } from "./picking.ts";
import { canTakeNow, handOverAtStart, handOverFirst } from "./startOn.ts";

// A task on Any machine on a cloud board (docs/features/fleet.md#any-machine, ADR 0039): the board picks the machine as
// Start planned starts it, and the machine asks for the go-ahead before it first starts anything on it.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

const SIGNED_IN = {
  runnerHost: {
    logins: {
      find: (command: string) => `/usr/bin/${command}`,
      run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    },
  },
};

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
    runner: { detachedSessions: { platform: "linux", run: processes.run }, ...SIGNED_IN },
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
    const run = s.sail.start(recorded.id);
    // Ended as Start planned ends it, whatever the hand-over did.
    // Cortex runs every machine's tasks itself (ADR 0042): no machine's own Sail starts it.
    return handOverAtStart(s, board.integrations.fleetSync, { run }, () => false, pickWith).finally(() =>
      s.sail.finish(run.id, { status: "skipped" }),
    );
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
  /** A second machine with the project set up, signed in. */
  const addSpare = async () => {
    const spare = await pair.addRunner("spare", { integrations: SIGNED_IN });
    const root = mkdtempSync(join(tmpdir(), "any-machine-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    return spare;
  };
  return { ...pair, project, task, pick, start, askGoAhead, startSession, processes, addSpare };
}

/** One pass of a cloud board's Start planned, as its engine runs it, with nothing started on the board itself. */
function sailPass(board: Awaited<ReturnType<typeof setup>>["board"]) {
  const s = board.services;
  const { fleet, fleetSync } = board.integrations;
  const pick = (taskId: string, roomOf?: (machineId: string) => number) =>
    pickFor(s, fleet, taskId, new Date(), roomOf);
  const sail = createSailEngine({
    services: () => s,
    bus: board.bus,
    runner: handOverFirst(
      { services: () => s, sync: fleetSync, runsSail: () => false, pick },
      { start: () => Promise.reject(new Error("nothing starts here")) },
    ),
    placement: cloudPlacement(
      boardPlacement(
        () => s,
        () => false,
      ),
      (taskId) => canTakeNow(s, fleet, taskId),
      {
        services: () => s,
        pick,
        workMachine: () => ({ machine: null, wait: null }),
        taskWorkMachine: () => ({ machine: null, wait: null }),
      },
    ),
    log: { warn: () => {} },
  });
  const pass = async () => {
    await sail.pass();
    await sail.idle();
  };
  return pass;
}

describe("Any machine on a cloud board", () => {
  it("picks the machine as Start planned starts the task, which is its go-ahead", async () => {
    const { board, runner, machine, task, start } = await setup();
    expect(await start()).toMatchObject({ machineId: machine.id, sail: false });
    expect(board.services.holds.get(task.id)).toMatchObject({
      machineId: machine.id,
    });
    // The pick isn't the task's machine: the next time it is picked again.
    expect(board.services.tasks.summary(task.id).runOn).toBe(ANY_MACHINE);
    // Cortex sends the start itself (ADR 0042): the machine, which keeps no copy, has nothing to ask first.
    expect(board.services.machinePicks.standing(task.id)?.goAheadAt).not.toBeNull();
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
  });

  it("refuses the go-ahead once the board took the task back, and the machine starts nothing", async () => {
    const { board, task, start, askGoAhead } = await setup();
    await start();
    asOwner(() => board.services.holds.forceRelease(task.id, "user"));
    expect(await askGoAhead()).toMatchObject({ given: false, why: expect.any(String) });
  });

  it("leaves a task started on its machine where it is when the machine drops out", async () => {
    const { board, machine, task, start } = await setup();
    const s = board.services;
    asOwner(() => s.tasks.update(task.id, { sail: true }, "user"));
    await start();
    s.disconnects.disconnected(machine.id);
    // ADR 0028: it may be working there, so it stays, flagged, with Sail off.
    expect(s.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(s.tasks.summary(task.id).sail).toBe(false);
    expect(s.machinePicks.standing(task.id)).toMatchObject({ machineId: machine.id });
  });

  it("gives a machine no more tasks than it has room for in one pass of Start planned", async () => {
    const { board, machine, project, task } = await setup();
    const s = board.services;
    const other = asOwner(() => s.tasks.create({ projectId: project.id, title: "And this", plan: PLAN }));
    asOwner(() => s.tasks.setRunOn(other.id, ANY_MACHINE, "user"));
    for (const t of [task, other]) asOwner(() => s.tasks.update(t.id, { sail: true }, "user"));
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    const pass = sailPass(board);
    await pass();
    const held = [task, other].filter((t) => s.holds.get(t.id));
    expect(held.length).toBe(1);
    // The other waits for room, its attempt unspent: it was never a candidate.
    const waiting = [task, other].find((t) => !s.holds.get(t.id))!;
    expect(s.sail.runsForTask(waiting.id)).toEqual([]);
    // The first start failed there (nothing starts in this test), so its room is free again.
    await pass();
    expect(s.holds.get(waiting.id)).not.toBeNull();
  });

  it("counts Cortex's start of a task toward its machine after the task leaves Planned", async () => {
    const { board, machine, task, pick } = await setup();
    const s = board.services;
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 2 });
    const now = new Date();
    expect(machineRoom(s, machine.id, now)).toBe(2);
    // Cortex runs the task's start itself (ADR 0042): the run names no machine, the hold says where it went.
    const recorded = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${task.id}:on`, summary: "start", taskId: task.id },
      dryRun: false,
    })!;
    const run = s.sail.start(recorded.id);
    await handOverAtStart(s, board.integrations.fleetSync, { run }, () => false, pick);
    expect(s.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(machineRoom(s, machine.id, now)).toBe(1);
    // The agent moves it along while the run goes on: it still takes its slot.
    asOwner(() => s.tasks.move(task.id, { status: "in_progress" }, "user"));
    expect(s.tasks.summaries({ status: "planned" })).toEqual([]);
    expect(machineRoom(s, machine.id, now)).toBe(1);
    s.sail.finish(run.id, { status: "succeeded" });
    expect(machineRoom(s, machine.id, now)).toBe(2);
  });

  it("leaves a task no machine can take in Planned, spending no attempt, and starts it once one can", async () => {
    const { board, machine, project, task, link } = await setup();
    const s = board.services;
    asOwner(() => s.tasks.update(task.id, { sail: true }, "user"));
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    const pass = sailPass(board);
    await link(false);
    await pass();
    expect(s.sail.runsForTask(task.id)).toEqual([]);
    expect(s.tasks.summary(task.id)).toMatchObject({ status: "planned", hold: null, attention: [] });
    expect(board.integrations.machinePickNow(task.id)).toMatchObject({ machineId: null, reason: "engine is offline" });
    await link(true);
    await pass();
    expect(s.holds.get(task.id)).toMatchObject({ machineId: machine.id });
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

describe("what a machine says of its free slots", () => {
  const LOAD: MachineLoad = { cpuBusy: 0.1, cpus: 4, memoryFree: 8e9, memoryTotal: 16e9 };
  /** The board's fleet, with every machine saying `freeSlots` in a reading `ageMs` old. */
  const saying = (fleet: PickFleet, freeSlots: number, ageMs = 0): PickFleet => ({
    waitFor: (id, project) => fleet.waitFor(id, project),
    can: (id, what) => fleet.can(id, what),
    checkouts: (id) => fleet.checkouts(id),
    clonesProjects: (id) => fleet.clonesProjects(id),
    reading: () => ({ reading: { ...LOAD, freeSlots }, ageMs }),
  });

  it("keeps the free slots of its own store there, not the most of the machine's boards", () => {
    const h = createTestHarness({ role: "cortex" });
    const engine = h.services.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "socket", deviceId: "engine-device" }],
    });
    const { fleet } = h.integrations;
    const said = (load: MachineLoad) => {
      fleet.heartbeat("engine-device", load);
      return fleet.reading(engine.id)?.reading.freeSlots;
    };
    // This board's store there is in its quiet hours; another board's has room.
    expect(said({ ...LOAD, freeSlots: 3, byBoard: { [FIRST_STORE]: 0, k3f9x2ab: 3 } })).toBe(0);
    // No store of this board there yet: it says nothing for it, and the board's room decides.
    expect(said({ ...LOAD, freeSlots: 3, byBoard: { k3f9x2ab: 3 } })).toBeUndefined();
    // A machine from before byBoard: the one number it has.
    expect(said({ ...LOAD, freeSlots: 2 })).toBe(2);
  });

  it("takes what the board gave a machine off the free slots it says, so tasks spread", async () => {
    const { board, machine, project, task, addSpare, start } = await setup();
    const s = board.services;
    const spare = await addSpare();
    for (const id of [machine.id, spare.machine.id]) s.sail.setMachineLimits(id, { maxConcurrent: 3 });
    const fleet = saying(board.integrations.fleet, 1);
    const tasks = [
      task,
      ...["Two", "Three"].map((title) => {
        const t = asOwner(() => s.tasks.create({ projectId: project.id, title, plan: PLAN }));
        asOwner(() => s.tasks.setRunOn(t.id, ANY_MACHINE, "user"));
        return t;
      }),
    ];
    // One pass, as withinRoom counts its picks out: each machine says one free slot, and gets one task.
    const now = new Date();
    const room = new Map<string, number>();
    const roomOf = (id: string) => room.get(id) ?? machineRoom(s, id, now);
    const picked = tasks.map((t) => {
      const pick = pickFor(s, fleet, t.id, now, roomOf);
      if (pick.machineId) room.set(pick.machineId, roomOf(pick.machineId) - 1);
      return pick.machineId;
    });
    expect(new Set(picked.slice(0, 2))).toEqual(new Set([machine.id, spare.machine.id]));
    expect(picked[2]).toBeNull();

    // Handed over and not started yet, a task Sail will start there takes its slot of what the machine says.
    asOwner(() => s.tasks.update(task.id, { sail: true }, "user"));
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    await start();
    const holder = s.holds.get(task.id)!.machineId;
    const other = holder === machine.id ? spare.machine.id : machine.id;
    expect(pickFor(s, fleet, tasks[1]!.id, new Date())).toMatchObject({ machineId: other });
  });

  it("passes over a machine Sail's daily cap or quiet hours hold there, but not for the user's own start", async () => {
    const { board, machine, project, task, addSpare } = await setup();
    const s = board.services;
    const spare = await addSpare();
    const { fleet } = board.integrations;
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 3, dailyRunCap: 1 });
    s.sail.setMachineLimits(spare.machine.id, { maxConcurrent: 3, dailyRunCap: 1 });
    // A start Cortex ran on each machine today, of another task, which counts toward its cap there.
    const ranOn = (machineId: string, title: string) => {
      const other = asOwner(() => s.tasks.create({ projectId: project.id, title, plan: PLAN }));
      const run = s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `start:${other.id}`, summary: "start", taskId: other.id },
        dryRun: false,
        ranOn: machineId,
      })!;
      s.sail.start(run.id);
      s.sail.finish(run.id, { status: "succeeded" });
    };
    ranOn(machine.id, "Earlier");
    expect(pickFor(s, fleet, task.id, new Date())).toMatchObject({ machineId: spare.machine.id });
    ranOn(spare.machine.id, "Earlier there");
    const none = pickFor(s, fleet, task.id, new Date());
    expect(none.machineId).toBeNull();
    expect(none.reason).toContain("daily run cap");
    // The user's session isn't Sail's: its limits don't hold it.
    expect(pickFor(s, fleet, task.id, new Date(), undefined, { byHand: true }).machineId).not.toBeNull();
    // Quiet hours all day on the first machine, its cap lifted: still passed over, and the task waits.
    s.sail.setMachineLimits(machine.id, {
      dailyRunCap: null,
      quietHours: { enabled: true, start: "00:00", end: "23:59" },
    });
    const quiet = pickFor(s, fleet, task.id, new Date());
    expect(quiet.machineId).toBeNull();
    expect(quiet.reason).toContain("quiet hours");
  });

  it("doesn't skip a machine for the free slots of a stale reading", async () => {
    const { board, machine, task } = await setup();
    const stale = saying(board.integrations.fleet, 0, READING_STALE_AFTER_MS + 1);
    expect(pickFor(board.services, stale, task.id, new Date())).toMatchObject({ machineId: machine.id });
    const fresh = saying(board.integrations.fleet, 0);
    expect(pickFor(board.services, fresh, task.id, new Date())).toMatchObject({ machineId: null });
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

  it("puts the task on one machine only when Sail and the user start it at once", async () => {
    const { board, task, start, startSession, processes, addSpare } = await setup();
    await addSpare();
    const results = await Promise.allSettled([start(), startSession()]);
    // Whichever picks first, the other goes to the machine it picked (or is refused while it does).
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    const hold = board.services.holds.get(task.id);
    expect(hold).not.toBeNull();
    expect(board.services.machinePicks.standing(task.id)?.machineId).toBe(hold!.machineId);
    expect(processes.started.length).toBeLessThanOrEqual(1);
    const picks = board.db
      .prepare("SELECT count(*) AS n FROM logbook_entries WHERE task_id = ? AND type = 'machine_picked'")
      .get(task.id) as { n: number };
    expect(picks.n).toBe(1);
  });

  it("keeps a task started on its machine there when the machine drops out, whoever started it", async () => {
    const { board, machine, task, start, startSession, processes } = await setup();
    const s = board.services;
    asOwner(() => s.tasks.update(task.id, { sail: true }, "user"));
    await start();
    await startSession();
    expect(processes.started.length).toBe(1);
    expect(s.machinePicks.mustAsk(task.id, machine.id)).toBe(false);
    // Its agent may be at work there: it stays, flagged, with Sail off (ADR 0028), and isn't picked again.
    s.disconnects.disconnected(machine.id);
    expect(s.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(s.tasks.summary(task.id).sail).toBe(false);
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
