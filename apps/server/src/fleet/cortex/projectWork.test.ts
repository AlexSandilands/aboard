import {
  ANY_MACHINE,
  CustomAction,
  customAutomationKey,
  MACHINE_REMOVED,
  SAIL_ORCHESTRATE,
  SAIL_START_PLANNED,
  type CustomTrigger,
} from "@repo/contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asRequester } from "../../services/requester.ts";
import { asOwner } from "../../test/signIn.ts";
import type { ScriptRequest } from "../../integrations/scriptRunner.ts";
import type { ShellRequest } from "../../integrations/shellCommand.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { sailPlace } from "./workWait.ts";
import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../../test/timeouts.ts";
import { leaveUnplaced } from "../../test/unplaced.ts";

// Work without a task on a cloud server (ADRs 0032, 0044): the server decides every run and sends it to a machine, which
// one, and that what no machine can do now waits rather than fails.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const HOURLY: CustomTrigger = { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } };
const ON_DONE: CustomTrigger = { kind: "status_change", to: "done", from: null };
const ON_PLANNED: CustomTrigger = { kind: "status_change", to: "planned", from: null };
const AGENT = CustomAction.parse({ kind: "agent", prompt: "Look around" });
const SHELL = CustomAction.parse({ kind: "shell", command: "make release" });

/** What one machine was asked to start. */
interface Did {
  agents: RunnerRequest[];
  commands: ShellRequest[];
  scripts: ScriptRequest[];
  /** Holds each command until it settles, when set. */
  wait?: Promise<void>;
}

const overridesFor = (did: Did, hold: { agent: Promise<void> | null } = { agent: null }, printed = { stdout: "" }) => ({
  // Signed in to Claude, so an agent can start there.
  runnerHost: {
    logins: {
      find: (command: string) => `/usr/bin/${command}`,
      run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    },
  },
  sailRunner: {
    async start(request, update) {
      did.agents.push(request);
      update?.({
        runner: "headless",
        sessionId: "11111111-2222-4333-8444-555555555555",
        costUsd: 0.5,
      });
      if (request.carriedTask) {
        request.onSession?.({
          harness: "claude-code",
          sessionId: "11111111-2222-4333-8444-555555555555",
          cwd: "/work/tree",
          machine: { id: "engine-instance", name: "engine" },
        });
      }
      // Ended by a stop, as a real agent's process is.
      await Promise.race([
        hold.agent,
        new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      return {
        runner: "headless",
        result: "Done",
        output: { summary: "Looked", handover: "Nothing waits" },
      };
    },
  } satisfies Runner,
  runShell: async (request: ShellRequest) => {
    did.commands.push(request);
    if (did.wait) await did.wait;
    return { exitCode: 0, output: "released", timedOut: false };
  },
  runScript: (request: ScriptRequest) => {
    did.scripts.push(request);
    return Promise.resolve({
      exitCode: 0,
      output: "ran",
      stdout: printed.stdout,
      stderr: "",
      stdoutTruncated: false,
      timedOut: false,
    });
  },
});

const nothing = (): Did => ({ agents: [], commands: [], scripts: [] });

async function setup() {
  const did = nothing();
  const hold: { agent: Promise<void> | null } = { agent: null };
  /** What the machine's scripts print. */
  const printed = { stdout: "" };
  // What the services stamp is the real time, so it is faked. It starts just past the hour: each sync moves the clocks
  // on a minute, and a test started near the hour would reach its next hourly slot a step early.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T10:05:00.000Z"));
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runner: overridesFor(did, hold, printed),
  });
  stops.push(pair.stop);
  const { board, runner, machine, clock, setUpFor } = pair;
  // The engines' clocks run on from the time the services stamp.
  clock.now = new Date();
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  board.services.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  const runOn = (machineId: string | null) =>
    asOwner(() => board.services.projects.update(project.id, { runOn: machineId }));
  /** An automation that is on in the project. */
  const automation = (name: string, trigger: CustomTrigger, action: CustomAction) => {
    const made = asOwner(() =>
      board.services.customAutomations.create({
        name,
        trigger,
        filters: { labels: [], excludeLabels: [] },
        action,
      } as never),
    );
    const key = customAutomationKey(made.id);
    asOwner(() => board.services.sail.setScope("board", null, key, { mode: "on" }));
    return { id: made.id, key };
  };
  const passes = async (...servers: Array<Pair["runner"]>) => {
    for (const server of servers) await server.integrations.sailSettled();
  };
  // What the services stamp moves on with the engines' clocks, so a run is made when its slot is due.
  const later = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
    vi.setSystemTime(Date.now() + minutes * 60_000);
  };
  const at = (iso: string) => {
    clock.now = new Date(iso);
    vi.setSystemTime(clock.now);
  };
  /** A finished task nothing holds, as an owner's. */
  const task = (title: string) => {
    const made = asOwner(() => board.services.tasks.create({ projectId: project.id, title, plan: PLAN }));
    asOwner(() => board.services.tasks.move(made.id, { status: "planned" }, "user"));
    asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
    return made;
  };
  const finish = (taskId: string) => asOwner(() => board.services.tasks.move(taskId, { status: "done" }, "user"));
  const runs = (key: string) => board.services.sail.history({ automation: key, limit: 50 }).runs;
  /** Another machine with the project set up, as the first has it. */
  const setUpOn = async (other: Awaited<ReturnType<Pair["addRunner"]>>) => {
    const root = mkdtempSync(join(tmpdir(), "project-work-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    other.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    await other.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(other.machine.id);
  };
  return {
    ...pair,
    did,
    hold,
    printed,
    project,
    runOn,
    automation,
    passes,
    later,
    at,
    task,
    finish,
    runs,
    setUpOn,
    cortex: board,
    runner,
  };
}

describe("a scheduled automation of a cloud server", () => {
  it("is decided by the server and sent to the project's machine as a job, which its own Sail never runs", async () => {
    const { board, runner, machine, project, did, runOn, automation, passes, later, runs } = await setup();
    leaveUnplaced(board.services, project.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    later(61);
    await passes(board, runner);
    // Nobody chose a machine: nothing runs, nothing failed.
    expect(did.commands).toEqual([]);
    expect(runs(key)).toEqual([]);

    runOn(machine.id);
    later(60);
    await passes(runner);
    expect(did.commands).toEqual([]);
    await passes(board, runner, board);
    expect(did.commands).toHaveLength(1);
    expect(did.commands[0]!.cwd).toBe(runner.services.projects.list()[0]!.workspaceRoot);
    expect(runs(key)).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id }, machine: null }]);
  });

  it("waits for a machine that is offline and runs once when it is back, however many slots passed", async () => {
    const { board, machine, did, project, runOn, automation, passes, later, link, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await link(false);
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }),
    ).toMatchObject({ machineId: machine.id, any: false, source: "project", wait: { reason: "offline" } });
    later(180);
    await passes(board);
    expect(did.commands).toEqual([]);
    expect(runs(key)).toEqual([]);

    await link(true);
    await passes(board, board);
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toHaveLength(1);
  });

  it("goes to the machine named for the automation, whatever the project's is", async () => {
    const { board, machine, did, runOn, automation, passes, later, runs, addRunner, setUpOn } = await setup();
    const spare = await addRunner("spare", { integrations: overridesFor(nothing()) });
    await setUpOn(spare);
    runOn(spare.machine.id);
    const { key, id } = automation("Nightly", HOURLY, SHELL);
    asOwner(() => board.services.customAutomations.setMachine(id, machine.id));
    later(60);
    await passes(board);
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toMatchObject([{ sentTo: { id: machine.id } }]);
  });

  it("waits for a machine again once its machine is removed", async () => {
    const { board, machine, project, runOn, automation } = await setup();
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await board.integrations.fleet.remove(machine.id);
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }),
    ).toMatchObject({ machineId: null, any: false, wait: { reason: "no-machine", detail: "Choose a machine" } });
  });

  it("runs nothing for a project with no repository, even with the machine picked", async () => {
    const { board, machine, automation, passes, later, runs } = await setup();
    const general = board.services.projects.general();
    const { key, id } = automation("Nightly", HOURLY, SHELL);
    asOwner(() => board.services.customAutomations.setMachine(id, machine.id));
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: general.id }),
    ).toMatchObject({ machineId: null, wait: { reason: "no-repository" } });
    later(60);
    await passes(board);
    expect(runs(key).filter((run) => run.projectId === general.id)).toEqual([]);
  });

  it("gives a machine only what holds the runs it is sent: no work, switches, automations or variables", async () => {
    const { board, machine, runOn, automation } = await setup();
    runOn(machine.id);
    automation("Nightly", HOURLY, SHELL);
    automation("Release", ON_DONE, SHELL);
    const config = board.services.sail.machineConfig(machine.id);
    expect(Object.keys(config).sort()).toEqual(["approvals", "engine", "paused"]);
  });

  it("takes over from a machine that ran it by itself, without a lost or doubled slot", async () => {
    const { board, machine, did, project, runOn, automation, passes, later, sync, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    // As a server from before ADR 0044 left it: the machine's, by the list in the config it last took.
    board.db
      .prepare("INSERT INTO sail_work (automation, project_id, machine_id) VALUES (?, ?, ?)")
      .run(key, project.id, machine.id);

    later(60);
    // The server leaves it to the machine until it has let go.
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }).wait,
    ).toMatchObject({ reason: "letting-go", detail: `Waiting for ${machine.name} to let go of it` });
    await passes(board);
    expect(did.commands).toHaveLength(0);

    // It hears it has none, and the server runs the slot itself from then on.
    await sync();
    await sync();
    expect(board.services.workPlaces.ownerOf(key, project.id)).toBeNull();
    await passes(board);
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toMatchObject([{ sentTo: { id: machine.id } }]);
  });

  it("runs nothing that is off in a project new to it when it is handed a task there", async () => {
    const { board, runner, machine, did, project, automation, passes, task, runs } = await setup();
    const { key } = automation("Plan check", ON_PLANNED, SHELL);
    for (const switched of [key, SAIL_START_PLANNED]) {
      asOwner(() => board.services.sail.setScope("board", null, switched, { mode: "on" }));
      asOwner(() => board.services.sail.setScope("project", project.id, switched, { mode: "off" }));
    }
    const held = task("Ship it");
    asOwner(() => board.services.tasks.update(held.id, { sail: "on" } as never, "user"));
    // Nothing else ties the machine to the project: no Runs on, and no other task held.
    await asOwner(() => board.integrations.fleetSync.handOver(held.id, machine.id, "user"));
    // Its Sail looks before the server reads its log again.
    await passes(runner);
    expect(did).toEqual(nothing());
    for (const switched of [key, SAIL_START_PLANNED]) {
      expect(runner.services.sail.history({ automation: switched, limit: 50 }).runs).toEqual([]);
    }
    expect(runs(key)).toEqual([]);
  });
});

describe("work without a task on Any machine", () => {
  /** A second machine with the project, and one agent at a time on each. */
  async function two() {
    const all = await setup();
    const { board, machine, addRunner, setUpOn } = all;
    const second = nothing();
    const spare = await addRunner("spare", { integrations: overridesFor(second) });
    await setUpOn(spare);
    for (const id of [machine.id, spare.machine.id]) {
      asOwner(() =>
        board.services.sail.setMachineLimits(id, { ...board.services.sail.machineLimits(id).limits, maxConcurrent: 1 }),
      );
    }
    return { ...all, spare, second };
  }

  it("picks a machine for each run, and passes over one with no free slot", async () => {
    const { board, machine, did, hold, runOn, automation, passes, later, runs, spare, second } = await two();
    runOn(ANY_MACHINE);
    // The first machine's agent goes on, so it has no room for the second automation's.
    let end!: () => void;
    hold.agent = new Promise((resolve) => (end = resolve));
    const first = automation("Look around", HOURLY, AGENT);
    const next = automation("Tidy up", HOURLY, AGENT);
    later(60);
    const pass = board.integrations.sailSettled();
    await expect.poll(() => did.agents.length + second.agents.length).toBe(2);
    expect([did.agents.length, second.agents.length]).toEqual([1, 1]);
    const sent = [...runs(first.key), ...runs(next.key)].map((run) => run.sentTo?.id);
    expect(sent).toEqual(expect.arrayContaining([machine.id, spare.machine.id]));
    end();
    await pass;
    await passes(board);

    // Each slot picks again: the next one goes wherever there is room then.
    later(60);
    await passes(board, board);
    expect(runs(first.key)).toHaveLength(2);
    expect(runs(next.key)).toHaveLength(2);
  });

  it("waits, saying why, while no machine can take it, and runs once one can", async () => {
    const { board, did, project, runOn, automation, passes, later, link, runs, machine } = await setup();
    runOn(ANY_MACHINE);
    const { key } = automation("Nightly", HOURLY, SHELL);
    const place = () => sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id });
    expect(place()).toMatchObject({ any: true, source: "project", machineId: machine.id, wait: null });
    await link(false);
    expect(place()).toMatchObject({ any: true, machineId: null, wait: { reason: "none-free" } });
    later(120);
    await passes(board);
    expect(runs(key)).toEqual([]);

    await link(true);
    await passes(board, board);
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toMatchObject([{ sentTo: { id: machine.id } }]);
  });

  it("takes Any machine for one automation, or for Orchestrate in one project, over the project's machine", async () => {
    const { board, machine, project, runOn, automation, addRunner, setUpOn } = await setup();
    const spare = await addRunner("spare", { integrations: overridesFor(nothing()) });
    await setUpOn(spare);
    runOn(spare.machine.id);
    const { key, id } = automation("Nightly", HOURLY, SHELL);
    asOwner(() => board.services.customAutomations.setMachine(id, ANY_MACHINE));
    board.services.workPlaces.setOrchestrateMachine(project.id, ANY_MACHINE);
    for (const automationKey of [key, SAIL_ORCHESTRATE]) {
      // Both are free: the pick goes by name.
      expect(
        sailPlace(board.services, board.integrations.fleet, { automation: automationKey, projectId: project.id }),
      ).toMatchObject({ any: true, source: "automation", picked: ANY_MACHINE, machineId: machine.id, wait: null });
    }
  });

  it("runs an automation set off by a task on Any machine on a machine picked for it", async () => {
    const { board, did, machine, runOn, automation, passes, task, finish, later, runs } = await setup();
    runOn(ANY_MACHINE);
    const { key } = automation("Release", ON_DONE, SHELL);
    const done = task("Ship it");
    later(1);
    finish(done.id);
    await passes(board);
    expect(did.commands).toMatchObject([{ command: "make release" }]);
    expect(runs(key)).toMatchObject([{ status: "succeeded", taskId: done.id, sentTo: { id: machine.id } }]);
  });
});

describe("an automation set off by a task no machine holds", () => {
  it("runs its command on the project's machine, in that machine's folder", async () => {
    const all = await setup();
    const { board, runner, machine, project, did, runOn, automation, passes, task, finish, sync, later, runs } = all;
    leaveUnplaced(board.services, project.id);
    const { key } = automation("Release", ON_DONE, SHELL);
    const done = task("Ship it");
    later(1);
    finish(done.id);
    await passes(board);
    // No machine: not a failed run, and not lost.
    expect(runs(key)).toEqual([]);

    runOn(machine.id);
    await passes(board, runner);
    expect(did.commands).toMatchObject([{ command: "make release" }]);
    expect(did.commands[0]!.cwd).toBe(runner.services.projects.list()[0]!.workspaceRoot);
    expect(runs(key)).toMatchObject([
      {
        status: "succeeded",
        taskId: done.id,
        sentTo: { id: machine.id },
        summary: `Ran "Release" for #${board.services.tasks.summary(done.id).number} on ${machine.name}`,
      },
    ]);
    await sync();
    await passes(board, runner);
    expect(did.commands).toHaveLength(1);
  });

  it("starts its agent there, counts it by the machine's limits and links the session to the task", async () => {
    const { board, machine, did, hold, runOn, automation, passes, task, finish, later, runs } = await setup();
    runOn(machine.id);
    // One at a time there, while the server's own limit has room for two.
    asOwner(() => {
      board.services.sail.updateEngine({ maxConcurrent: 2 });
      board.services.sail.setMachineLimits(machine.id, { maxConcurrent: 1 });
    });
    const { key } = automation("Write it up", ON_DONE, AGENT);
    const [one, two, three] = [task("One"), task("Two"), task("Three")];
    later(1);
    finish(one.id);
    await passes(board);
    expect(did.agents).toMatchObject([
      {
        options: { runner: "headless" },
        carriedTask: { id: one.id, title: "One" },
        run: { taskId: null },
      },
    ]);
    expect(runs(key)).toMatchObject([
      { status: "succeeded", taskId: one.id, sentTo: { id: machine.id }, costUsd: 0.5 },
    ]);
    expect(board.services.tasks.summary(one.id).links).toMatchObject([
      { kind: "agent_session", ref: { harness: "claude-code", cwd: "/work/tree" } },
    ]);
    // An agent still at work takes the machine's one slot, whatever the server's own limit says.
    let end!: () => void;
    hold.agent = new Promise((resolve) => (end = resolve));
    finish(two.id);
    const pass = board.integrations.sailSettled();
    await expect.poll(() => did.agents.length).toBe(2);
    finish(three.id);
    board.integrations.sailPass();
    await expect.poll(() => runs(key).length).toBe(2);
    expect(did.agents).toHaveLength(2);
    hold.agent = null;
    end();
    await pass;
    await passes(board, board);
    expect(did.agents).toHaveLength(3);
  });

  it("carries the skill its agent names, installed before the agent starts", async () => {
    const { board, runner, machine, did, runOn, automation, passes, task, finish, later } = await setup();
    runOn(machine.id);
    board.services.skills.add({ body: "---\nname: triage\ndescription: Triage\n---\nLook at each defect." });
    const installed: string[] = [];
    vi.spyOn(runner.services.skillSync, "install").mockImplementation(async ({ skills }) => {
      installed.push(...skills.map((s) => `${s.name}: ${s.body}`));
      // Before the agent: none has started yet.
      expect(did.agents).toEqual([]);
    });
    automation("Triage", ON_DONE, CustomAction.parse({ kind: "agent", prompt: "Triage it", skill: "triage" }));
    const done = task("One");
    later(1);
    finish(done.id);
    await passes(board);
    expect(did.agents).toMatchObject([{ skill: "triage" }]);
    expect(installed).toEqual(["triage: ---\nname: triage\ndescription: Triage\n---\nLook at each defect."]);
  });

  it("says its skill is off instead of running its agent without it, and runs once it is on again", async () => {
    const { board, machine, did, runOn, automation, passes, task, finish, later, runs } = await setup();
    runOn(machine.id);
    board.services.skills.add({ body: "---\nname: triage\n---\nLook at each defect." });
    const { key } = automation("Triage", ON_DONE, CustomAction.parse({ kind: "agent", prompt: "Go", skill: "triage" }));
    board.services.skills.setOn("triage", false);
    const reason = "Its skill triage is off: switch it on in Settings → Skills";
    expect(board.services.sail.automations().find((a) => a.key === key)?.blocked).toBe(reason);
    const done = task("One");
    later(1);
    finish(done.id);
    await passes(board);
    expect(did.agents).toEqual([]);
    expect(runs(key)).toEqual([]);

    board.services.skills.setOn("triage", true);
    await passes(board);
    expect(did.agents).toMatchObject([{ skill: "triage" }]);
  });

  it("starts no agent on a task nobody approved", async () => {
    const { board, machine, project, did, runOn, automation, passes, later, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Write it up", { kind: "status_change", to: "planned", from: null }, AGENT);
    later(1);
    const added = board.services.tasks.create({ projectId: project.id, title: "From elsewhere", plan: PLAN });
    board.services.tasks.move(added.id, { status: "planned" }, "agent");
    await passes(board);
    expect(did.agents).toEqual([]);
    expect(runs(key)).toEqual([]);
  });

  it("is one server's when the trigger fires as the task is handed over", async () => {
    const { board, runner, machine, did, runOn, automation, passes, later, sync, task, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Tell", { kind: "status_change", to: "in_progress", from: null }, SHELL);
    const moved = task("Build it");
    await sync();
    later(1);
    const handing = board.integrations.fleetSync.handOver(moved.id, machine.id, "user");
    await passes(board);
    await handing;
    asOwner(() => board.services.tasks.move(moved.id, { status: "in_progress" }, "claude"));
    // Cortex runs it, on the machine the task is on: the machine keeps no copy to run it again (ADR 0042).
    await sync();
    await passes(board, runner, board);
    await sync();
    await passes(board, runner);
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toHaveLength(1);
  });

  it("isn't done again by the machine that takes the task afterwards", async () => {
    const { board, runner, machine, did, runOn, automation, passes, later, sync, task } = await setup();
    runOn(machine.id);
    automation("Plan check", { kind: "status_change", to: "planned", from: null }, AGENT);
    later(1);
    const planned = task("Build it");
    await passes(board);
    expect(did.agents).toHaveLength(1);
    await board.integrations.fleetSync.handOver(planned.id, machine.id, "user");
    await sync();
    await passes(board, runner);
    expect(did.agents).toHaveLength(1);
  });
});

describe("an automation of a project that is a folder on one machine", () => {
  it("runs on that machine, in the folder, and waits once the machine is removed", async () => {
    const { board, runner, machine, did, automation, passes, sync, later, runs } = await setup();
    const folder = mkdtempSync(join(tmpdir(), "project-work-notes-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const notes = asOwner(() => board.services.projects.create({ onMachine: { machineId: machine.id, folder } }));
    expect(notes.runOn).toBe(machine.id);
    const { key } = automation("Release", ON_DONE, SHELL);
    const done = asOwner(() => board.services.tasks.create({ projectId: notes.id, title: "Tidy", plan: PLAN }));
    later(1);
    asOwner(() => board.services.tasks.move(done.id, { status: "done" }, "user"));
    await passes(board, runner);
    expect(did.commands).toMatchObject([{ command: "make release", cwd: folder }]);
    expect(runs(key)).toMatchObject([{ status: "succeeded", taskId: done.id, sentTo: { id: machine.id } }]);
    // The machine's own project is the folder, not a clone.
    expect(runner.services.projects.list().map((project) => project.workspaceRoot)).toContain(folder);

    await sync();
    await board.integrations.fleet.remove(machine.id);
    expect(sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: notes.id })).toMatchObject(
      { machineId: null, wait: { reason: "no-machine", detail: MACHINE_REMOVED } },
    );
  });

  it("runs in the new folder once the project is pointed at another", async () => {
    const { board, runner, machine, did, automation, passes, later } = await setup();
    const first = mkdtempSync(join(tmpdir(), "project-work-notes-"));
    const second = mkdtempSync(join(tmpdir(), "project-work-notes-"));
    stops.push(() => {
      for (const folder of [first, second]) rmSync(folder, { recursive: true, force: true });
    });
    const notes = asOwner(() =>
      board.services.projects.create({ onMachine: { machineId: machine.id, folder: first } }),
    );
    automation("Release", ON_DONE, SHELL);
    const finishOne = async (title: string) => {
      const done = asOwner(() => board.services.tasks.create({ projectId: notes.id, title, plan: PLAN }));
      later(1);
      asOwner(() => board.services.tasks.move(done.id, { status: "done" }, "user"));
      await passes(board, runner);
    };
    await finishOne("Tidy");
    asOwner(() => board.services.projects.update(notes.id, { onMachine: { machineId: machine.id, folder: second } }));
    await finishOne("Tidy again");
    expect(did.commands.map((c) => c.cwd)).toEqual([first, second]);
    // The machine's project moved with it: still one, now at the new folder.
    const here = runner.services.workingCopies.projectFor({
      id: notes.id,
      title: "notes",
      remote: null,
      remoteUrl: null,
    });
    expect(here?.workspaceRoot).toBe(second);
  });
});

describe("a schedule by the board's clock", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const DAILY: CustomTrigger = {
    kind: "schedule",
    schedule: { kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" },
  };

  it("says where it runs, and when next by the board's time, whatever the machine's", async () => {
    const { board, machine, project, clock, runOn, automation } = await setup();
    runOn(machine.id);
    const { key } = automation("Morning", DAILY, SHELL);
    board.services.settings.update({ timeZone: "Asia/Tokyo" });
    board.services.fleet.observe(machine.id, { version: "1.0.0", protocolVersion: 1, timeZone: "Europe/London" });
    const at = new Date("2026-06-15T12:00:00.000Z");
    clock.now = at;
    const place = () =>
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }, at);
    expect(place()).toMatchObject({ machineName: machine.name, timeZone: "Asia/Tokyo", wait: null });
    // 09:00 in Tokyo, which has no summer time, is midnight UTC.
    expect(place().nextAt).toBe("2026-06-16T00:00:00.000Z");

    asOwner(() => board.services.sail.setScope("board", null, key, { mode: "off" }));
    expect(place().nextAt).toBeNull();
    leaveUnplaced(board.services, project.id);
    expect(place()).toMatchObject({ machineId: null, wait: { reason: "no-machine", detail: "Choose a machine" } });
  });

  it("doesn't run a slot again when the board's time zone moves", async () => {
    const { board, did, machine, runOn, automation, passes, at, runs } = await setup();
    board.services.settings.update({ timeZone: "UTC" });
    runOn(machine.id);
    const { key } = automation("Morning", DAILY, SHELL);
    at("2026-01-06T09:30:00.000Z");
    await passes(board);
    expect(did.commands).toHaveLength(1);
    // East: 09:00 there was hours before the run, though its local stamp is the next day's.
    board.services.settings.update({ timeZone: "Pacific/Auckland" });
    await passes(board);
    // West: 09:00 there was the day before's, before the run too.
    board.services.settings.update({ timeZone: "America/New_York" });
    await passes(board);
    expect(did.commands).toHaveLength(1);
    // 09:00 in New York is 14:00 UTC: a new slot.
    at("2026-01-06T14:30:00.000Z");
    await passes(board);
    expect(did.commands).toHaveLength(2);
    expect(runs(key)).toHaveLength(2);
  });
});

describe("a script of a cloud server's automation", () => {
  const CHECK = { language: "sh" as const, body: "list-tickets", timeoutSeconds: 60 };

  it("is tested on the machine, by the signed-in owner only", async () => {
    const { board, runner, machine, project, did, runOn, link } = await setup();
    leaveUnplaced(board.services, project.id);
    const input = { projectId: project.id, script: CHECK, role: "action" as const, name: "Draft" };
    const test = () => asOwner(() => board.services.customAutomations.testScript(input));
    await expect(test()).rejects.toThrow("Choose a machine for App first");
    runOn(machine.id);
    for (const kind of ["client", "connector", "runner"] as const) {
      await expect(
        asRequester({ kind, id: "d1", name: "Agent" }, () => board.services.customAutomations.testScript(input)),
      ).rejects.toThrow("Only the user tests a script");
    }
    await expect(board.services.customAutomations.testScript(input)).rejects.toThrow("Only the user tests a script");
    expect(did.scripts).toEqual([]);

    const result = await test();
    expect(result).toMatchObject({ exitCode: 0, error: null });
    const folder = runner.services.projects.list()[0]!.workspaceRoot;
    expect(did.scripts).toMatchObject([{ body: "list-tickets", cwd: folder }]);
    expect(Object.values(did.scripts[0]!.env)).toContain("https://github.com/acme/app");

    await link(false);
    await expect(test()).rejects.toThrow("The test can't run now");
    expect(did.scripts).toHaveLength(1);
  });

  it("runs on the machine when a task sets it off", async () => {
    const { board, machine, did, runOn, automation, passes, task, finish, later, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Release", ON_DONE, CustomAction.parse({ kind: "script", ...CHECK }));
    const done = task("Ship it");
    later(1);
    finish(done.id);
    await passes(board, board);
    expect(did.scripts).toMatchObject([{ body: "list-tickets" }]);
    expect(runs(key)).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id } }]);
  });

  it("checks on the machine, and the server starts one agent there for each thing it finds, once", async () => {
    const { board, runner, machine, did, printed, runOn, automation, passes, later, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Tickets", HOURLY, CustomAction.parse({ kind: "agent", prompt: "Do it", check: CHECK }));
    printed.stdout = '{"key":"T-1"}\n';
    later(61);
    // The machine runs each job on its own; the server reads how it went on a later pass.
    await vi.waitFor(async () => {
      await passes(board);
      expect(runs(key)).toHaveLength(1);
    }, SERVER_WAIT);
    later(60);
    await vi.waitFor(async () => {
      await passes(board);
      expect(did.scripts).toHaveLength(2);
    }, SERVER_WAIT);
    await passes(board, board, board);
    expect(did.scripts).toHaveLength(2);
    expect(did.scripts[0]!.cwd).toBe(runner.services.projects.list()[0]!.workspaceRoot);
    expect(did.agents).toHaveLength(1);
    expect(runs(key)).toMatchObject([{ status: "succeeded", sentTo: { id: machine.id }, taskId: null }]);
  });
});

describe("a restart while a machine works for a task nobody holds", () => {
  /** An agent going on the machine, with the pass of the server's that started it. */
  async function going() {
    const all = await setup();
    const { board, runner, machine, hold, runOn, automation, task, finish, later, did } = all;
    // A read of a job is held until the job says something, or the machine's process ends with its memory of it.
    const { jobs } = runner.integrations.runnerHost;
    const read = jobs.read.bind(jobs);
    let restart!: () => void;
    const restarted = new Promise<void>((resolve) => (restart = resolve));
    vi.spyOn(jobs, "read").mockImplementation((id, after, wait) =>
      Promise.race([read(id, after, wait), restarted.then(() => ({ id, state: "unknown" as const, updates: [] }))]),
    );
    runOn(machine.id);
    const { key } = automation("Write it up", ON_DONE, AGENT);
    const done = task("One");
    let end!: () => void;
    hold.agent = new Promise((resolve) => (end = resolve));
    later(1);
    finish(done.id);
    const pass = board.integrations.sailSettled();
    await expect.poll(() => did.agents.length).toBe(1);
    return { ...all, key, done, end, restart, pass };
  }

  it("reads the agent's job again after the server's own restart, and starts no second one", async () => {
    const { board, did, key, runs, end, pass, passes } = await going();
    const recovered = board.services.sail.recover();
    expect(recovered.reattach).toHaveLength(1);
    const read = board.integrations.reattach(recovered.reattach);
    end();
    await read;
    await pass;
    await passes(board, board);
    expect(did.agents).toHaveLength(1);
    expect(runs(key)).toHaveLength(1);
    expect(runs(key)[0]).toMatchObject({ status: "succeeded", costUsd: 0.5 });
  });

  it("fails the run when the machine restarts, and doesn't start it again", async () => {
    const { board, runner, did, key, runs, end, restart, pass, passes } = await going();
    // Its record of the run stays.
    runner.services.sail.recover();
    restart();
    await pass;
    end();
    await passes(board, board);
    expect(did.agents).toHaveLength(1);
    expect(runs(key)).toMatchObject([{ status: "failed", needsAttention: true }]);
  });
});

describe("one agent and one stop per task on a machine", () => {
  it("never starts a second agent when the board asks again for a run its machine forgot", async () => {
    const { board, runner, machine, did, runOn, automation, later, passes, net } = await setup();
    runOn(machine.id);
    automation("Nightly", HOURLY, AGENT);
    const work = runner.integrations.runnerHost.work;
    const spy = vi.spyOn(work, "start");
    let lostId: string | null = null;
    net.answering = async (path) => {
      if (path !== "/fleet/jobs" || lostId) return;
      const job = spy.mock.calls.map(([j]) => j as { id: string; kind: string }).find((j) => j.kind === "project-run")!;
      await vi.waitFor(() => expect(runner.services.sail.adopted(job.id)?.status).toBe("succeeded"), SERVER_WAIT);
      runner.integrations.runnerHost.jobs.forget(job.id);
      lostId = job.id;
      net.loseAnswers = 1;
    };
    later(61);
    await passes(board);
    expect(lostId).toBeTruthy();
    expect(spy.mock.calls.map(([j]) => (j as { id: string }).id)).toEqual([lostId, lostId]);
    expect(did.agents).toHaveLength(1);
  });

  it("keeps which task a run it was sent was for, so a give-up and the code state find its worktree", async () => {
    const { board, runner, machine, did, runOn, automation, later, task, sync } = await setup();
    runOn(machine.id);
    automation("Tell", ON_PLANNED, AGENT);
    later(1);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    await sync();
    await board.integrations.sailSettled();
    expect(did.agents).toHaveLength(1);
    const adopted = runner.services.sail.adoptedForTask(made.id);
    expect(adopted.map((r) => r.id)).toEqual([did.agents[0]!.run.id]);
    expect(runner.services.sail.adoptedForTask("another-task")).toEqual([]);
  });

  it(
    "pushes or keeps a dirty worktree of a run it was sent when it gives the task up, and shows it in the code state",
    async () => {
      const folder = mkdtempSync(join(tmpdir(), "adopted-"));
      stops.push(() => rmSync(folder, { recursive: true, force: true }));
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
      const trees = join(folder, "worktrees");
      const root = join(folder, "repo");
      mkdirSync(root);
      git(root, "init", "-q", "-b", "main");
      // Its own identity, so the give-up's commit doesn't depend on the computer's git config (CI has none).
      git(root, "config", "user.name", "T");
      git(root, "config", "user.email", "t@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "init");
      const pair = await createBoardAndRunner({
        runnerWorktreesDir: trees,
        runner: { log: { info() {}, warn() {} }, sailGit: defaultRunGit },
      });
      stops.push(pair.stop);
      const { board, runner, machine } = pair;
      const s = board.services;
      const project = asOwner(() =>
        s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: root } }),
      );
      const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan: PLAN, sail: true }));
      await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
      const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
      const here = await runner.services.workingCopies.folderProject(carried.project);
      const worktree = join(trees, "work");
      git(root, "worktree", "add", "-q", "-b", "work", worktree);
      writeFileSync(join(worktree, "dirty.txt"), "work");
      const recorded = s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: task.id, summary: "Edit", taskId: task.id, projectId: project.id },
        dryRun: false,
      });
      const run = s.sail.start(recorded!.id);
      s.sail.ranOn(run.id, machine.id);
      // As the machine takes a run it is sent: no task of its own, only which one it was for.
      runner.services.sail.adopt({ ...run, taskId: null }, here.id, task.id);
      runner.services.sail.settle(run.id, "succeeded", { worktreePath: worktree });
      s.sail.finish(run.id, { status: "succeeded", worktreePath: worktree });
      const state = await board.integrations.remoteWork.codeState(task.id);
      expect(state.kind === "answered" ? state.state.dirty : null).toHaveLength(1);
      const gave = await runner.integrations.runnerHost.release.giveUp(task.id, carried);
      const accounted = new Set([...gave.pushed, ...gave.kept].map((w) => ("path" in w ? w.path : w)));
      expect([...accounted]).toEqual([worktree]);
      // A checkout, a worktree, commits and a push: a dozen git processes, ~12 s on a busy Windows runner.
    },
    PROCESS_TEST_TIMEOUT,
  );

  it("gives up nothing of a folder a session on another machine names, whatever is at that path here", async () => {
    const folder = mkdtempSync(join(tmpdir(), "adopted-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const trees = join(folder, "worktrees");
    const root = join(folder, "repo");
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "T");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "init");
    const pair = await createBoardAndRunner({
      runnerWorktreesDir: trees,
      runner: { log: { info() {}, warn() {} }, sailGit: defaultRunGit },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: root } }),
    );
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan: PLAN, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const elsewhere = join(folder, "elsewhere");
    git(root, "worktree", "add", "-q", "-b", "unrelated", elsewhere);
    writeFileSync(join(elsewhere, "scratch.txt"), "edit");
    // A session another machine ran, in a folder that has the same path as this one's.
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
          cwd: elsewhere,
          machine: { id: "different-instance", name: "laptop" },
        },
      },
      "claude",
    );
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    await runner.services.workingCopies.folderProject(carried.project);
    const gave = await runner.integrations.runnerHost.release.giveUp(task.id, carried);
    expect([...gave.pushed, ...gave.kept]).toEqual([]);
  });

  it("leaves a run sent since a loss alone when that loss's give-up comes late, after its job was forgotten", async () => {
    const folder = mkdtempSync(join(tmpdir(), "adopted-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const trees = join(folder, "worktrees");
    const root = join(folder, "repo");
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "T");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "init");
    const pair = await createBoardAndRunner({
      runnerWorktreesDir: trees,
      runner: { log: { info() {}, warn() {} }, sailGit: defaultRunGit },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: root } }),
    );
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan: PLAN, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    const here = await runner.services.workingCopies.folderProject(carried.project);
    const worktree = join(trees, "newer");
    git(root, "worktree", "add", "-q", "-b", "newer", worktree);
    writeFileSync(join(worktree, "new.txt"), "new work");
    const recorded = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: task.id, summary: "Edit", taskId: task.id, projectId: project.id },
      dryRun: false,
    });
    const run = s.sail.start(recorded!.id);
    // Sent under the task's count 4, after the loss at 2 whose give-up is late; its job is long forgotten.
    runner.services.sail.adopt({ ...run, taskId: null }, here.id, task.id, 4);
    runner.services.sail.settle(run.id, "succeeded", { worktreePath: worktree });
    const gave = await runner.integrations.runnerHost.release.giveUp(task.id, carried, 2);
    const accounted = [...gave.pushed, ...gave.kept].map((w) => ("path" in w ? w.path : w));
    expect(accounted).not.toContain(worktree);
    expect(git(worktree, "status", "--porcelain")).toContain("new.txt");
  });

  it("leaves a second run sent since a loss alone when it is kept while the late give-up reads the first's branch", async () => {
    const folder = mkdtempSync(join(tmpdir(), "adopted-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const trees = join(folder, "worktrees");
    const root = join(folder, "repo");
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "T");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "init");
    const first = join(trees, "first");
    const second = join(trees, "second");
    let reading!: () => void;
    const read = new Promise<void>((resolve) => (reading = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    const sailGit: RunGit = async (args, cwd, env) => {
      if (args.join(" ") === "rev-parse --abbrev-ref HEAD" && cwd.endsWith("first")) {
        reading();
        await resumed;
      }
      return defaultRunGit(args, cwd, env);
    };
    const pair = await createBoardAndRunner({
      runnerWorktreesDir: trees,
      runner: { log: { info() {}, warn() {} }, sailGit },
    });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() =>
      s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder: root } }),
    );
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan: PLAN, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    const here = await runner.services.workingCopies.folderProject(carried.project);
    const sent = (fence: number, worktree: string) => {
      git(root, "worktree", "add", "-q", "-b", worktree.endsWith("first") ? "first" : "second", worktree);
      writeFileSync(join(worktree, "new.txt"), "new work");
      const recorded = s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: `${task.id}:${fence}`, summary: "Edit", taskId: task.id, projectId: project.id },
        dryRun: false,
      });
      const run = s.sail.start(recorded!.id);
      runner.services.sail.adopt({ ...run, taskId: null }, here.id, task.id, fence);
      runner.services.sail.settle(run.id, "succeeded", { worktreePath: worktree });
    };
    // Both sent after the loss at 2, whose give-up is late: the second finishes while the first's branch is read.
    sent(4, first);
    const giving = runner.integrations.runnerHost.release.giveUp(task.id, carried, 2);
    await read;
    sent(5, second);
    resume();
    const gave = await giving;
    const accounted = [...gave.pushed, ...gave.kept].map((w) => ("path" in w ? w.path : w));
    expect(accounted).not.toContain(second);
    expect(git(second, "status", "--porcelain")).toContain("new.txt");
    expect(git(root, "branch", "--list", "second", "--format=%(refname:short)").trim()).toBe("second");
    expect(git(root, "log", "-1", "--format=%s", "second")).toBe("init\n");
  });

  it("counts a run's job once in what is in flight", async () => {
    const { board, runner, machine, did, runOn, automation, later, hold } = await setup();
    runOn(machine.id);
    automation("Weekly", HOURLY, AGENT);
    later(61);
    let release!: () => void;
    hold.agent = new Promise((resolve) => (release = resolve));
    const pass = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(did.agents).toHaveLength(1), SERVER_WAIT);
      expect(runner.integrations.runnerHost.workInFlight()).toBe(1);
    } finally {
      release();
      await pass;
    }
  });

  it("stops a held task's command with the task", async () => {
    const { board, machine, did, runOn, sync, automation, later, task } = await setup();
    runOn(machine.id);
    automation("Tell", { kind: "status_change", to: "in_progress", from: null }, SHELL);
    const made = task("Build it");
    await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));
    later(1);
    await sync();
    asOwner(() => board.services.tasks.move(made.id, { status: "in_progress" }, "user"));
    let end!: () => void;
    did.wait = new Promise((resolve) => (end = resolve));
    const pending = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(did.commands).toHaveLength(1), SERVER_WAIT);
      await board.integrations.fleetSync.stopHeld(made.id);
      expect(did.commands[0]!.signal?.aborted).toBe(true);
    } finally {
      end();
      await pending;
    }
  });

  it("stops an agent sent for a task no machine holds", async () => {
    const { board, machine, hold, did, task, runOn, automation, later } = await setup();
    runOn(machine.id);
    automation("Do it", ON_PLANNED, AGENT);
    later(1);
    const made = task("Ship it");
    let end!: () => void;
    hold.agent = new Promise((resolve) => (end = resolve));
    const going = board.integrations.sailSettled();
    try {
      await vi.waitFor(() => expect(did.agents).toHaveLength(1), SERVER_WAIT);
      expect(board.services.holds.get(made.id)).toBeNull();
      expect(board.services.sail.runsForTask(made.id)[0]).toMatchObject({
        status: "running",
        sentTo: { id: machine.id },
      });
      const stopped = await board.integrations.stopTask(made.id, "requested");
      expect(stopped.stopped.length).toBeGreaterThan(0);
      expect(did.agents[0]!.signal?.aborted).toBe(true);
    } finally {
      end();
      await going;
    }
  });

  it("ends the runs it sent a machine when that machine's runs are ended", () => {
    return (async () => {
      const { board, machine, project } = await setup();
      const s = board.services;
      const run = s.sail.record({
        automation: SAIL_ORCHESTRATE,
        candidate: { dedupeKey: "test", summary: "Look", projectId: project.id },
        dryRun: false,
        sentTo: { id: machine.id, name: machine.name },
      })!;
      s.sail.start(run.id);
      expect(s.sail.usage([SAIL_ORCHESTRATE], "", machine.id).active).toBe(1);
      s.sail.endMachineRuns(machine.id, "machine replaced");
      expect(s.sail.usage([SAIL_ORCHESTRATE], "", machine.id).active).toBe(0);
    })();
  });

  it("counts and ends a run of a task Cortex sent a machine, by where it went, once the machine is replaced", async () => {
    const { board, machine, project } = await setup();
    const s = board.services;
    const made = asOwner(() => s.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN }));
    const run = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: made.id, summary: "Build it", taskId: made.id, projectId: project.id },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    // A held task's run names no machine of its own: where it went is what `ranOn` recorded.
    s.sail.ranOn(run.id, machine.id);
    const old = { ...machine, id: "old-install", name: "old", disconnectedAt: "2026-01-01T00:00:00.000Z" };
    expect(s.replacements.refusal(old as never, s.fleet.get(machine.id))).toContain("has a Sail run going");
    expect(s.sail.endMachineRuns(machine.id, "machine replaced")).toBe(1);
    expect(s.sail.history({ automation: SAIL_START_PLANNED, limit: 5 }).runs[0]?.status).toBe("failed");
    expect(s.replacements.refusal(old as never, s.fleet.get(machine.id))).toBeNull();
  });

  it("refuses to replace an install with one that has a run Cortex sent it going", async () => {
    const { board, machine, project } = await setup();
    const s = board.services;
    const run = s.sail.record({
      automation: SAIL_ORCHESTRATE,
      candidate: { dedupeKey: "test", summary: "Look", projectId: project.id },
      dryRun: false,
      sentTo: { id: machine.id, name: machine.name },
    })!;
    s.sail.start(run.id);
    const old = { ...machine, id: "old-install", name: "old", disconnectedAt: "2026-01-01T00:00:00.000Z" };
    expect(s.replacements.refusal(old as never, s.fleet.get(machine.id))).toContain("has a Sail run going");
  });
});

describe("a folder project's folder on its machine", () => {
  it("is refused when it is a file, a relative path or the runner's own data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-rules-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const trees = join(dir, "own-worktrees");
    mkdirSync(trees);
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: trees });
    stops.push(pair.stop);
    const { runner } = pair;
    const project = join(dir, "notes");
    mkdirSync(project);
    const file = join(dir, "notes.txt");
    writeFileSync(file, "hello");
    const mapped = (id: string, folder: string) =>
      runner.services.workingCopies.folderProject({ id, title: "Notes", remote: null, remoteUrl: null, folder });
    await expect(mapped("p-file", file)).rejects.toThrow(/is a file, not a folder/);
    await expect(mapped("p-relative", ".")).rejects.toThrow(/isn't a full path/);
    await expect(mapped("p-own", trees)).rejects.toThrow(/runner's own/);
    await expect(mapped("p-holds-own", dir)).rejects.toThrow(/holds the runner's own/);
    expect((await mapped("p-ok", project)).workspaceRoot).toBe(project);
  });

  it("is one folder however it is spelt: a link to it, or a trailing slash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-spelling-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: join(dir, "trees") });
    stops.push(pair.stop);
    const { runner } = pair;
    const real = join(dir, "notes");
    mkdirSync(real);
    const link = join(dir, "notes-link");
    // A junction on Windows, which needs no rights there to make; a link elsewhere.
    symlinkSync(real, link, "junction");
    const mapped = (id: string, folder: string) =>
      runner.services.workingCopies.folderProject({ id, title: "Notes", remote: null, remoteUrl: null, folder });
    const first = await mapped("p-1", real);
    // Another of the board's projects can't take it by a link to it.
    await expect(mapped("p-2", link)).rejects.toThrow(/already another project's folder/);
    // The same project named by the link, or with a trailing slash, is the same project.
    expect((await mapped("p-1", link)).id).toBe(first.id);
    expect((await mapped("p-1", `${real}/`)).id).toBe(first.id);
    // An agent's project at a folder becomes the board's when Cortex names it with a trailing slash.
    const drafts = join(dir, "drafts");
    mkdirSync(drafts);
    const agents = runner.services.projects.create({ title: "Drafts", workspaceRoot: drafts });
    expect((await mapped("p-3", `${drafts}/`)).id).toBe(agents.id);
  });

  // Windows takes `..` off a path before the file system sees it, so only elsewhere does a link come first.
  it.skipIf(process.platform === "win32")(
    "judges, finds and keys a folder as the file system reads it: a link, then `..`",
    async () => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "folder-dotdot-")));
      stops.push(() => rmSync(dir, { recursive: true, force: true }));
      const trees = join(dir, "trees");
      const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: trees });
      stops.push(pair.stop);
      const { runner } = pair;
      const notes = join(dir, "notes");
      mkdirSync(join(notes, "child"), { recursive: true });
      const alias = join(dir, "alias");
      symlinkSync(join(notes, "child"), alias);
      const mapped = (id: string, folder: string) =>
        runner.services.workingCopies.folderProject({ id, title: "Notes", remote: null, remoteUrl: null, folder });
      const first = await mapped("p-1", notes);
      // `alias/..` is `notes`, not `dir`: another project can't take it that way, and the same one is found by it.
      await expect(mapped("p-2", `${alias}/..`)).rejects.toThrow(/already another project's folder/);
      expect((await mapped("p-1", `${alias}/..`)).id).toBe(first.id);
      // A link inside the runner's own folder that leads out with `..` is judged where it leads, and finds no project
      // of the runner's rooted at its own folder.
      mkdirSync(join(trees, "own"), { recursive: true });
      const own = runner.services.projects.create({ title: "Own", workspaceRoot: trees });
      const ownInside = runner.services.projects.create({ title: "Own inside", workspaceRoot: join(trees, "own") });
      const ok = join(dir, "ok");
      mkdirSync(join(ok, "child"), { recursive: true });
      symlinkSync(join(ok, "child"), join(trees, "out"));
      const out = await mapped("p-3", `${join(trees, "out")}/..`);
      expect(out.id).not.toBe(own.id);
      // A folder whose name holds a backslash is its own folder, never the runner's project in its own folder spelt with
      // a slash. The runner's projects table keys both alike, so it is refused rather than mapped to that one.
      const lookalike = join(dir, "trees\\own");
      mkdirSync(lookalike);
      await expect(mapped("p-4", lookalike)).rejects.toThrow(/already uses this workspace: Own inside/);
      expect(runner.services.workingCopies.boardProjectId(ownInside.id)).toBeNull();
      // Archived, that project would be brought back by the same key: it is refused, and stays archived and unmapped.
      runner.services.projects.update(ownInside.id, { archived: true });
      await expect(mapped("p-5", lookalike)).rejects.toThrow(/can't be told apart from/);
      expect(runner.services.projects.get(ownInside.id).archivedAt).not.toBeNull();
      expect(runner.services.workingCopies.boardProjectId(ownInside.id)).toBeNull();
    },
  );

  describe("a checkout chosen on the machine brings back no archived project but its own", () => {
    const pair = async () => {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-archived-")));
      stops.push(() => rmSync(dir, { recursive: true, force: true }));
      const made = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: join(dir, "trees") });
      stops.push(made.stop);
      return { dir, runner: made.runner };
    };

    // A backslash is part of a name only off Windows.
    it.skipIf(process.platform === "win32")("refuses another folder its projects table keys alike", async () => {
      const { dir, runner } = await pair();
      mkdirSync(join(dir, "trees", "own"), { recursive: true });
      const own = runner.services.projects.create({ title: "Own", workspaceRoot: join(dir, "trees", "own") });
      runner.services.projects.update(own.id, { archived: true });
      const lookalike = join(dir, "trees\\own");
      mkdirSync(lookalike);
      await expect(runner.services.workingCopies.setCheckout({ id: "p-1", ...COPIED }, lookalike)).rejects.toThrow(
        /can't be told apart from/,
      );
      expect(runner.services.projects.get(own.id).archivedAt).not.toBeNull();
      expect(runner.services.workingCopies.boardProjectId(own.id)).toBeNull();
    });

    it("refuses a folder whose archived project is another board project's", async () => {
      const { dir, runner } = await pair();
      const folder = join(dir, "app");
      mkdirSync(folder);
      const theirs = await runner.services.workingCopies.setCheckout({ id: "p-1", ...COPIED }, folder);
      runner.services.projects.update(theirs.id, { archived: true });
      await expect(
        runner.services.workingCopies.setCheckout(
          { id: "p-2", title: "Other", remote: "github.com/acme/other", remoteUrl: "https://github.com/acme/other" },
          folder,
        ),
      ).rejects.toThrow(`${folder} is already another project's folder on `);
      expect(runner.services.projects.get(theirs.id).archivedAt).not.toBeNull();
      expect(runner.services.workingCopies.boardProjectId(theirs.id)).toBe("p-1");
    });
  });

  it("doesn't let a link retargeted at another project's folder carry its project there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-retarget-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: join(dir, "trees") });
    stops.push(pair.stop);
    const { runner } = pair;
    const ok = join(dir, "ok");
    const other = join(dir, "other");
    mkdirSync(ok);
    mkdirSync(other);
    const link = join(dir, "link");
    symlinkSync(other, link, "junction");
    const mapped = (id: string, folder: string) =>
      runner.services.workingCopies.folderProject({ id, title: "Notes", remote: null, remoteUrl: null, folder });
    await mapped("p-1", ok);
    const second = await mapped("p-2", link);
    expect((await mapped("p-2", link)).id).toBe(second.id);
    // The link now leads to p-1's folder: p-2, named by the same link, can't follow it there.
    unlinkSync(link);
    symlinkSync(ok, link, "junction");
    await expect(mapped("p-2", link)).rejects.toThrow(/already another project's folder/);
  });

  it("is still sent to the launch dialogs once it has gained a git remote the owner hasn't keyed it by", async () => {
    const folder = mkdtempSync(join(tmpdir(), "folder-launch-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine } = pair;
    await board.integrations.fleet.check(machine.id);
    const project = asOwner(() =>
      board.services.projects.create({ title: "Local notes", onMachine: { machineId: machine.id, folder } }),
    );
    // An agent's call there named the origin the folder has gained: noticed, not yet the project's key.
    board.services.projects.resolve({
      projectId: project.id,
      workspacePath: folder,
      origin: "git@github.com:acme/notes.git",
      machineId: machine.id,
    });
    expect(board.services.projects.get(project.id)).toMatchObject({
      repository: null,
      onMachine: { remote: "github.com/acme/notes" },
    });
    const options = await board.integrations.remoteWork.sessionOptions(machine, project.id);
    expect(options.workspaceRoot).toBe(folder);
  });

  it("follows its folder to where the owner moved it, for the launch dialogs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-launch-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const [a, b] = [join(dir, "a"), join(dir, "b")];
    mkdirSync(a);
    mkdirSync(b);
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine } = pair;
    await board.integrations.fleet.check(machine.id);
    const project = asOwner(() =>
      board.services.projects.create({ title: "Local notes", onMachine: { machineId: machine.id, folder: a } }),
    );
    const remote = board.integrations.remoteWork;
    expect((await remote.sessionOptions(machine, project.id)).workspaceRoot).toBe(a);
    asOwner(() => board.services.projects.update(project.id, { onMachine: { machineId: machine.id, folder: b } }));
    expect((await remote.sessionOptions(machine, project.id)).workspaceRoot).toBe(b);
  });

  it("is set up before its first task runs there, for the launch dialogs", async () => {
    const folder = mkdtempSync(join(tmpdir(), "folder-launch-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine } = pair;
    await board.integrations.fleet.check(machine.id);
    const project = asOwner(() =>
      board.services.projects.create({ title: "Local notes", onMachine: { machineId: machine.id, folder } }),
    );
    const remote = board.integrations.remoteWork;
    // The T3 Code dialog first, on its own: nothing else has set the project up there yet.
    const t3 = await remote
      .t3Before(machine, { op: "projectOptions", projectId: project.id, task: { labels: [], suggestedModel: null } })
      .then(
        () => "answered",
        (error: unknown) => String(error),
      );
    // Set up, so it got as far as T3 Code, which this machine doesn't run.
    expect(t3).toMatch(/T3 Code is not running/);
    const options = await remote.sessionOptions(machine, project.id);
    expect(options.workspaceRoot).toBe(folder);
    expect(options.isRepo).toBe(false);
  });
});
