import { CustomAction, customAutomationKey, SAIL_REVIEW_PRS, type CustomTrigger } from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import type { ScriptRequest } from "../scriptRunner.ts";
import type { ShellRequest } from "../shellCommand.ts";
import type { Runner, RunnerRequest } from "../../sail/types.ts";
import { sailPlace } from "./workWait.ts";

// Work without a task on a cloud server (ADR 0032): which machine does it, that one machine does it at a time, and that
// what no machine can do now waits rather than fails.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

type Pair = Awaited<ReturnType<typeof createBoardAndRunner>>;

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };
const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const HOURLY: CustomTrigger = { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } };
const ON_DONE: CustomTrigger = { kind: "status_change", to: "done", from: null };
const AGENT = CustomAction.parse({ kind: "agent", prompt: "Look around" });
const SHELL = CustomAction.parse({ kind: "shell", command: "make release" });

/** What one machine was asked to start. */
interface Did {
  agents: RunnerRequest[];
  commands: ShellRequest[];
  scripts: ScriptRequest[];
}

const overridesFor = (did: Did, hold: { agent: Promise<void> | null } = { agent: null }) => ({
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
      update?.({ runner: "headless", sessionId: "11111111-2222-4333-8444-555555555555", costUsd: 0.5 });
      if (request.unheldTask) {
        request.onSession?.({
          harness: "claude-code",
          sessionId: "11111111-2222-4333-8444-555555555555",
          cwd: "/work/tree",
          machine: { id: "engine-instance", name: "engine" },
        });
      }
      await hold.agent;
      return {
        runner: "headless",
        result: "Done",
        output: { summary: "Looked", handover: "Nothing waits" },
      };
    },
  } satisfies Runner,
  runShell: (request: ShellRequest) => {
    did.commands.push(request);
    return Promise.resolve({ exitCode: 0, output: "released", timedOut: false });
  },
  runScript: (request: ScriptRequest) => {
    did.scripts.push(request);
    return Promise.resolve({
      exitCode: 0,
      output: "ran",
      stdout: "",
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
  const pair = await createBoardAndRunner({ boardRole: "cortex", runner: overridesFor(did, hold) });
  stops.push(pair.stop);
  const { board, runner, machine, clock, setUpFor } = pair;
  // What the services stamp is the real time: the engines' clocks run on from it.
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
  const later = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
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
  return { ...pair, did, hold, project, runOn, automation, passes, later, task, finish, runs, cortex: board, runner };
}

describe("a scheduled automation of a cloud server", () => {
  it("runs on the project's machine, by that machine's own Sail, and shows on the server", async () => {
    const { board, runner, machine, did, runOn, automation, passes, later, sync, runs } = await setup();
    const { key } = automation("Nightly", HOURLY, SHELL);
    await sync();
    later(61);
    await passes(board, runner);
    // Nobody chose a machine: nothing runs, nothing failed.
    expect(did.commands).toEqual([]);
    expect(runs(key)).toEqual([]);

    runOn(machine.id);
    await sync();
    later(60);
    await passes(board, runner);
    expect(did.commands).toHaveLength(1);
    expect(did.commands[0]!.cwd).toBe(runner.services.projects.list()[0]!.workspaceRoot);
    await sync();
    expect(runs(key)).toMatchObject([{ status: "succeeded", machine: { id: machine.id } }]);
  });

  it("waits for a machine that is offline and runs once when it is back, however many slots passed", async () => {
    const { board, runner, machine, did, project, runOn, automation, passes, later, sync, link, runs } = await setup();
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await sync();
    await link(false);
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }),
    ).toMatchObject({ machineId: machine.id, source: "project", wait: { reason: "offline" } });
    // The machine is asleep: its Sail makes no pass while three slots go by, and the server starts nothing either.
    later(180);
    await passes(board);
    expect(did.commands).toEqual([]);
    expect(runs(key)).toEqual([]);

    await link(true);
    await passes(runner, runner);
    await sync();
    expect(did.commands).toHaveLength(1);
    expect(runs(key)).toHaveLength(1);
  });

  it("is only ever one machine's while it moves to another, whichever hears of it first", async () => {
    const { board, runner, machine, did, project, runOn, automation, passes, later, sync, link, addRunner } =
      await setup();
    const second = nothing();
    const spare = await addRunner("spare", { integrations: overridesFor(second) });
    const root = mkdtempSync(join(tmpdir(), "project-work-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    spare.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    spare.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    await board.integrations.fleet.check(spare.machine.id);
    const spareSync = () => board.integrations.fleetSync.pump(spare.machine.id);

    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await sync();
    await spareSync();
    later(60);
    await passes(runner, spare.app);
    expect([did.commands.length, second.commands.length]).toEqual([1, 0]);
    await sync();

    // Moved while the first machine can't be told: it may still run a slot, so the second isn't given any.
    await link(false);
    runOn(spare.machine.id);
    await spareSync();
    later(60);
    await passes(runner, spare.app);
    expect([did.commands.length, second.commands.length]).toEqual([2, 0]);
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }).wait,
    ).toMatchObject({ reason: "letting-go", detail: "Waiting for engine to let go of it" });

    // Back: it says what it did, takes the change, and only then is the work the other's.
    await link(true);
    await sync();
    await sync();
    await spareSync();
    await passes(runner, spare.app);
    expect([did.commands.length, second.commands.length]).toEqual([2, 0]);
    later(60);
    await passes(runner, spare.app);
    expect([did.commands.length, second.commands.length]).toEqual([2, 1]);
  });

  it("waits for a machine again once its machine is removed", async () => {
    const { board, machine, project, runOn, automation, sync } = await setup();
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await sync();
    expect(board.services.workPlaces.ownerOf(key, project.id)).toBe(machine.id);
    await board.integrations.fleet.remove(machine.id);
    expect(board.services.workPlaces.ownerOf(key, project.id)).toBeNull();
    expect(
      sailPlace(board.services, board.integrations.fleet, { automation: key, projectId: project.id }),
    ).toMatchObject({ machineId: null, wait: { reason: "no-machine", detail: "Choose a machine" } });
  });

  it("goes on at the install that replaced its machine, without the slots the old one did", async () => {
    const { board, runner, machine, did, project, runOn, automation, passes, later, sync, link, addRunner } =
      await setup();
    const after = nothing();
    const fresh = await addRunner("engine 2", { integrations: overridesFor(after) });
    const root = mkdtempSync(join(tmpdir(), "project-work-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    fresh.app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, root);
    fresh.app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, root);
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    await sync();
    later(60);
    await passes(runner);
    await sync();
    expect(did.commands).toHaveLength(1);

    // Only a machine that connects by itself is replaced, so both are made to look like one.
    for (const { id } of [machine, fresh.machine]) {
      const { instanceId, name, routes } = board.services.fleet.get(id);
      const { device } = board.services.devices.add({ kind: "runner", name, instanceId });
      board.services.fleet.update(id, { routes: [{ kind: "socket", deviceId: device.id }, ...routes] });
    }
    await link(false);
    board.services.disconnects.disconnected(machine.id);
    asOwner(() =>
      board.services.replacements.replace(
        machine.id,
        { id: fresh.machine.id, instanceId: fresh.app.instanceId },
        "user",
      ),
    );
    expect(board.services.workPlaces.ownerOf(key, project.id)).toBe(machine.id);
    const config = board.services.sail.machineConfig(machine.id, { projectWork: true });
    fresh.app.services.runnerSail.apply({ ...config, revision: "after", projects: [] });
    await passes(fresh.app);
    expect(after.commands).toEqual([]);
    later(60);
    await passes(fresh.app);
    expect(after.commands).toHaveLength(1);
  });

  it("is told only of the projects it has something to do with", async () => {
    const { board, machine, project, runOn, automation } = await setup();
    const other = asOwner(() =>
      board.services.projects.create({ title: "Secret", repository: "github.com/acme/secret" }),
    );
    asOwner(() => board.services.projects.update(other.id, { variables: [{ name: "token", value: "not yours" }] }));
    asOwner(() => board.services.sail.setScope("project", other.id, SAIL_REVIEW_PRS, { mode: "on" }));
    runOn(machine.id);
    const { key } = automation("Nightly", HOURLY, SHELL);
    const config = board.services.sail.machineConfig(machine.id, { projectWork: true });
    expect(config.work).toEqual([{ automation: key, projectId: project.id }]);
    expect(JSON.stringify(config)).not.toContain(other.id);
    expect(JSON.stringify(config)).not.toContain("not yours");
  });
});

describe("an automation set off by a task no machine holds", () => {
  it("runs its command on the project's machine, in that machine's folder", async () => {
    const { board, runner, machine, did, runOn, automation, passes, task, finish, sync, later, runs } = await setup();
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
    const { board, machine, did, runOn, automation, passes, task, finish, later, runs } = await setup();
    runOn(machine.id);
    asOwner(() =>
      board.services.sail.setMachineLimits(machine.id, {
        ...board.services.sail.machineLimits(machine.id).limits,
        dailyRunCap: 1,
      }),
    );
    const { key } = automation("Write it up", ON_DONE, AGENT);
    const [one, two] = [task("One"), task("Two")];
    later(1);
    finish(one.id);
    await passes(board);
    expect(did.agents).toMatchObject([
      { options: { runner: "headless" }, unheldTask: { id: one.id, title: "One" }, run: { taskId: null } },
    ]);
    expect(runs(key)).toMatchObject([
      { status: "succeeded", taskId: one.id, sentTo: { id: machine.id }, costUsd: 0.5 },
    ]);
    expect(board.services.tasks.summary(one.id).links).toMatchObject([
      { kind: "agent_session", ref: { harness: "claude-code", cwd: "/work/tree" } },
    ]);
    // The machine's cap is reached, whatever the server's own limits say.
    finish(two.id);
    await passes(board);
    expect(did.agents).toHaveLength(1);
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
    runner.services.tasks.move(moved.id, { status: "in_progress" }, "claude");
    // The server hears of the move before the machine's Sail looked: the task is the machine's all the same.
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
