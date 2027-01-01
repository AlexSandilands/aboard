import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANY_MACHINE, SAIL_START_PLANNED, type MachinePick } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { createSailEngine } from "../../sail/engine.ts";
import { cloudPlacement } from "../../sail/placement.ts";
import { pickFor } from "./picking.ts";
import { canTakeNow, handOverAtStart, handOverFirst } from "./startOn.ts";

// A task on Any machine on a cloud board (docs/features/fleet.md#any-machine, ADR 0039): the board picks the machine as
// Start planned starts it, and sends the start itself.

const stops: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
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
    return handOverAtStart(s, board.integrations.fleetSync, { run }, pickWith).finally(() =>
      s.sail.finish(run.id, { status: "skipped" }),
    );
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
    await spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    return spare;
  };
  return { ...pair, project, task, pick, start, startSession, processes, addSpare };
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
      { services: () => s, sync: fleetSync, pick },
      { start: () => Promise.reject(new Error("nothing starts here")) },
    ),
    placement: cloudPlacement((taskId) => canTakeNow(s, fleet, taskId), {
      services: () => s,
      pick,
      workMachine: () => ({ machine: null, wait: null }),
      taskWorkMachine: () => ({ machine: null, wait: null }),
    }),
    log: { warn: () => {} },
  });
  const pass = async () => {
    await sail.pass();
    await sail.idle();
  };
  return pass;
}

describe("Any machine on a cloud board", () => {
  it("waits for an offline machine with no attempt spent, then starts only as many tasks as it has room for", async () => {
    const { board, runner, machine, project, task, link } = await setup();
    const s = board.services;
    const other = asOwner(() => s.tasks.create({ projectId: project.id, title: "And this", plan: PLAN }));
    asOwner(() => s.tasks.setRunOn(other.id, ANY_MACHINE, "user"));
    for (const t of [task, other]) asOwner(() => s.tasks.update(t.id, { sail: true }, "user"));
    s.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    s.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    const pass = sailPass(board);

    await link(false);
    await pass();
    for (const t of [task, other]) {
      expect(s.sail.runsForTask(t.id)).toEqual([]);
      expect(s.tasks.summary(t.id)).toMatchObject({ status: "planned", hold: null, attention: [] });
    }

    await link(true);
    await pass();
    const started = [task, other].find((t) => s.holds.get(t.id))!;
    const waiting = [task, other].find((t) => !s.holds.get(t.id))!;
    expect([started, waiting]).not.toContain(undefined);
    expect(s.holds.get(started.id)).toMatchObject({ machineId: machine.id });
    expect(s.sail.runsForTask(waiting.id)).toEqual([]);
    // The pick isn't the task's machine: the next time it is picked again. The machine keeps no copy of it (ADR 0042).
    expect(s.tasks.summary(started.id).runOn).toBe(ANY_MACHINE);
    expect(s.machinePicks.standing(started.id)?.machineId).toBe(machine.id);
    expect(() => runner.services.tasks.summary(started.id)).toThrow("Task not found");

    // The first start failed (nothing starts in this test), so its room is free again.
    await pass();
    expect(s.holds.get(waiting.id)).not.toBeNull();
    expect(s.sail.runsForTask(started.id)).toHaveLength(1);
  });
});

describe("Any machine when the user starts a session", () => {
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
    // Its agent may be at work there: it stays, flagged, with Sail off (ADR 0028), and isn't picked again.
    s.disconnects.disconnected(machine.id);
    expect(s.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(s.tasks.summary(task.id).sail).toBe(false);
  });
});
