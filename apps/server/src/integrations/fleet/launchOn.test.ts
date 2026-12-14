import { SAIL_START_PLANNED, type StartSessionResult, type StartT3ThreadInput } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { boardPlacement } from "../../sail/placement.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { LaunchSpec } from "../terminal.ts";
import { createLaunchHandOver } from "./launchOn.ts";
import type { SpawnSsh } from "./ssh.ts";

// Hand-over at launch (ADR 0020): a session from the hand-off window on a Backlog task set to run on a machine hands
// the task there first, then starts through the routes a held task's sessions take.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A board and an "engine" runner; `sshOut` is what the board's ssh check of the machine prints. */
async function setup(sshOut = "checked\n") {
  const spawned: LaunchSpec[] = [];
  const spawn: SpawnSsh = () => ({
    onStdout: (listener) => queueMicrotask(() => listener(sshOut)),
    onStderr: () => {},
    exit: new Promise((resolve) => setTimeout(() => resolve({ code: 0 }), 0)),
    kill: () => {},
  });
  const pair = await createBoardAndRunner({
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    board: {
      fleet: { spawn },
      terminalHost: () => ({ platform: "linux", env: {}, readFile: () => null, which: () => "/usr/bin/xterm" }),
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return Promise.resolve();
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const backlog = board.services.tasks.create({ projectId: project.id, title: "Shape it" });
  const planned = board.services.tasks.create({
    projectId: project.id,
    title: "Ship it",
    plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
  });
  for (const task of [backlog, planned]) board.services.tasks.setRunOn(task.id, machine.id, "user");
  return { ...pair, backlog, planned, spawned };
}

const planSession = {
  harness: "claude-code",
  mode: "plan",
  prompt: "Plan it",
  model: null,
  workspace: { mode: "current" },
};

describe("a session on a Backlog task set to run on a machine", () => {
  it("hands the task over, then runs there: Plan with me on engine plans it on engine", async () => {
    const { board, backlog, machine, spawned, sync } = await setup();
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
    // The dialog's options are the machine's, as for a task it holds.
    const options = await board.request(`/api/tasks/${backlog.id}/session-launch-options`);
    expect(await options.json()).toMatchObject({ machine: { name: "engine" }, taskBranches: [] });

    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({ launched: true, error: null });

    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
    expect(JSON.stringify(spawned.at(-1))).toContain("tmux new-session -A");
    await sync();
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session");
    expect(link?.kind === "agent_session" && link.ref.machine?.name).toBe("engine");
    // Still in Backlog: planning it moves it on, there.
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
  });

  it("stops saying the machine's session runs once the task is taken back, since nothing reports it any more", async () => {
    const { board, backlog, sync } = await setup();
    await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    await sync();
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session")!;
    board.services.links.setSnapshot(link.id, { status: "input", inApp: false, lastActivityAt: "2026-01-01" });
    board.services.notifications.notify({
      kind: "session_waiting",
      taskId: backlog.id,
      title: "Session waiting for input",
      body: "",
      dedupeKey: `session:${link.kind === "agent_session" ? `${link.ref.harness}:${link.ref.sessionId}` : ""}:input:2026-01-01`,
    });
    board.services.holds.forceRelease(backlog.id, "user");
    // What it said of the wait is over too.
    expect(board.services.notifications.list({ kind: "session_waiting" }).items[0]?.readAt).not.toBeNull();
    const after = board.services.tasks.detail(backlog.id).links.find((l) => l.id === link.id);
    expect(after?.kind === "agent_session" && after.snapshot).toEqual({ status: "unknown", inApp: false });
  });

  it("isn't handed over to a machine whose T3 Code can't start the thread", async () => {
    const { board, backlog } = await setup();
    const start: StartT3ThreadInput = {
      prompt: "Plan it",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
      runtimeMode: "full-access",
      workspace: { mode: "current" },
    };
    // The runner's T3 Code isn't running in the test.
    await expect(board.integrations.startT3Thread(backlog.id, start, "user")).rejects.toThrow(
      "T3 Code isn't running on engine",
    );
    await expect(board.integrations.t3LaunchOptions(backlog.id)).rejects.toThrow("T3 Code isn't running on engine");
    expect(board.services.holds.get(backlog.id)).toBeNull();
  });

  it("answers the machine's T3 options for a project it has, by the board's id", async () => {
    const { board, runner, machine, planned, backlog } = await setup();
    const project = board.services.projects.get(backlog.projectId);
    // The runner has the project once one of its tasks was there.
    await board.integrations.fleetSync.handOver(planned.id, machine.id, "user");
    // It doesn't hold this task: it is asked by project, and its own T3 Code says it isn't running.
    await expect(
      runner.integrations.runnerHost.interactive.t3({
        op: "projectOptions",
        projectId: project.id,
        task: { labels: [], suggestedModel: null },
      }),
    ).rejects.toThrow("T3 Code is not running");
    await expect(
      runner.integrations.runnerHost.interactive.t3({
        op: "projectOptions",
        projectId: "not-a-project",
        task: { labels: [], suggestedModel: null },
      }),
    ).rejects.toThrow("isn't set up on");
  });
});

describe("handing a Backlog task over at launch", () => {
  /** A flagged Backlog task with a task it blocks, both set to run on engine. */
  async function withDependent(sshOut?: string) {
    const s = await setup(sshOut);
    const { board, backlog, machine } = s;
    board.services.tasks.update(backlog.id, { sail: true }, "user");
    const dependent = board.services.tasks.create({ projectId: backlog.projectId, title: "After it" });
    board.services.tasks.update(dependent.id, { addBlockedBy: [backlog.id] }, "user");
    board.services.tasks.setRunOn(dependent.id, machine.id, "user");
    return { ...s, dependent };
  }

  it("sends what a flagged task blocks only once the session has started", async () => {
    const { board, backlog, dependent, machine } = await withDependent();
    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    expect(res.status).toBe(201);
    expect(board.services.holds.get(dependent.id)).toMatchObject({ machineId: machine.id });
  });

  it("takes the task back, and leaves what it blocks here, when the session can't start once it is there", async () => {
    const { board, backlog, dependent } = await withDependent("tmux=no\nchecked\n");
    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: { message: string } };
    expect(error.message).toContain(`#${backlog.number} was taken back from engine.`);
    expect(board.services.holds.get(backlog.id)).toBeNull();
    expect(board.services.holds.get(dependent.id)).toBeNull();
    const kinds = board.services.tasks.detail(backlog.id).events.map((e) => e.type);
    expect(kinds).toEqual(expect.arrayContaining(["handed_over", "released"]));
  });

  it("refuses a second launch while one is handing the task over", async () => {
    const { board, backlog, machine } = await setup();
    const send = () => board.request(`/api/tasks/${backlog.id}/sessions`, { method: "POST", json: planSession });
    const [first, second] = await Promise.all([send(), send()]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const refused = first.status === 409 ? first : second;
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(
      "A session is already starting",
    );
    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
  });

  it("hands nothing over for a session the machine would refuse anyway", async () => {
    const { board, backlog } = await setup();
    const res = await board.request(`/api/tasks/${backlog.id}/sessions`, {
      method: "POST",
      json: { ...planSession, workspace: { mode: "existing_worktree", worktreePath: "/w/x", branch: "x" } },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "a session there starts in a new worktree or in its checkout",
    );
    expect(board.services.tasks.detail(backlog.id).events.map((e) => e.type)).not.toContain("handed_over");
  });

  it("goes the same way for a custom hand-off that starts a session", async () => {
    const { board, backlog, machine } = await setup();
    board.services.settings.update({
      providers: [{ id: "claude-code", enabled: true }],
      customHandoffs: [
        {
          id: "shape",
          name: "Shape it",
          prompt: "{{task}}",
          target: "claude-code",
          skipDialog: true,
          model: "inherit",
          workspace: "current",
          projectIds: null,
        },
      ],
    });
    const res = await board.request(`/api/tasks/${backlog.id}/custom-handoffs/shape`, { method: "POST", json: {} });
    expect(res.status).toBe(201);
    expect(board.services.holds.get(backlog.id)).toMatchObject({ machineId: machine.id });
  });
});

describe("a session on a Planned task set to run on a machine", () => {
  it("isn't handed over at launch: Sail's Start planned does that", async () => {
    const { board, planned } = await setup();
    const options = await board.request(`/api/tasks/${planned.id}/session-launch-options`);
    expect(((await options.json()) as { machine: unknown }).machine).toBeNull();
    await board.request(`/api/tasks/${planned.id}/sessions`, { method: "POST", json: planSession });
    expect(board.services.holds.get(planned.id)).toBeNull();
  });
});

describe("picking a machine in the task's panel (ADR 0023)", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const pick = (s: Setup, taskId: string, runOn: string | null, handOver = true) =>
    s.board.request(`/api/tasks/${taskId}/run-on`, {
      method: "PUT",
      json: { runOn, ...(handOver ? { handOver } : {}) },
    });
  const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;
  const holdOf = (s: Setup, taskId: string) => s.board.services.holds.get(taskId);

  it("only saves the choice without the flag, as the hand-off window's pick does", async () => {
    const s = await setup();
    s.board.services.tasks.setRunOn(s.backlog.id, null, "user");
    expect((await pick(s, s.backlog.id, s.machine.id, false)).status).toBe(200);
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe(s.machine.id);
    expect(holdOf(s, s.backlog.id)).toBeNull();
  });

  it("hands a Planned task over too, and one already set to the machine", async () => {
    const s = await setup();
    expect((await pick(s, s.planned.id, s.machine.id)).status).toBe(200);
    expect(holdOf(s, s.planned.id)).toMatchObject({ machineId: s.machine.id });
    expect(s.board.services.tasks.summary(s.planned.id).status).toBe("planned");
  });

  it("hands nothing over for this machine", async () => {
    const s = await setup();
    expect((await pick(s, s.backlog.id, "here")).status).toBe(200);
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe("here");
    expect(holdOf(s, s.backlog.id)).toBeNull();
  });

  it("goes where the project's default says, when that is picked", async () => {
    const s = await setup();
    expect((await pick(s, s.backlog.id, null)).status).toBe(200);
    expect(holdOf(s, s.backlog.id)).toBeNull();
    s.board.services.projects.update(s.backlog.projectId, { runOn: s.machine.id });
    // The project's own change hands nothing over.
    expect(holdOf(s, s.backlog.id)).toBeNull();
    expect((await pick(s, s.backlog.id, null)).status).toBe(200);
    expect(holdOf(s, s.backlog.id)).toMatchObject({ machineId: s.machine.id });
  });

  it("keeps the choice when the machine can't be reached, says who holds the task, and hands over when picked again", async () => {
    const s = await setup();
    s.board.services.tasks.setRunOn(s.backlog.id, null, "user");
    await s.link(false);
    const refused = await pick(s, s.backlog.id, s.machine.id);
    expect(refused.status).toBe(409);
    expect(await errorOf(refused)).toBe(
      `This board still holds #${s.backlog.number}: engine can't be reached. Choose engine again to hand it over.`,
    );
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe(s.machine.id);
    expect(holdOf(s, s.backlog.id)).toBeNull();

    await s.link(true);
    expect((await pick(s, s.backlog.id, s.machine.id)).status).toBe(200);
    expect(holdOf(s, s.backlog.id)).toMatchObject({ machineId: s.machine.id });
  });

  it("says the same when the machine refuses the task", async () => {
    const s = await setup();
    s.net.rewrite = (path, res) =>
      path === "/fleet/tasks"
        ? Response.json({ error: { code: "CONFLICT", message: "Not now." } }, { status: 409 })
        : res;
    const refused = await pick(s, s.backlog.id, s.machine.id);
    expect(refused.status).toBe(409);
    expect(await errorOf(refused)).toMatch(/^This board still holds #\d+: .*Not now\. Choose engine again/);
    expect(holdOf(s, s.backlog.id)).toBeNull();
  });

  it("is refused, and saves nothing, while a session is starting on the task or another pick hands it over", async () => {
    const s = await setup();
    const launch = s.board.request(`/api/tasks/${s.backlog.id}/sessions`, { method: "POST", json: planSession });
    const during = await pick(s, s.backlog.id, "here");
    expect(during.status).toBe(409);
    expect(await errorOf(during)).toContain("A session is already starting");
    expect((await launch).status).toBe(201);
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe(s.machine.id);

    const both = await Promise.all([pick(s, s.planned.id, s.machine.id), pick(s, s.planned.id, s.machine.id)]);
    expect(both.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(await errorOf(both.find((r) => r.status === 409)!)).toContain("is already being handed over");
    expect(holdOf(s, s.planned.id)).toMatchObject({ machineId: s.machine.id });
  });

  it("is refused, and saves nothing, while Sail is handing the task over", async () => {
    const s = await setup();
    const { fleetSync } = s.board.integrations;
    const going = fleetSync.handOver(s.planned.id, s.machine.id, "sail");
    for (const runOn of ["here", s.machine.id]) {
      const refused = await pick(s, s.planned.id, runOn);
      expect(refused.status).toBe(409);
      // Not "This board still holds": the task is about to be on the machine.
      expect(await errorOf(refused)).toBe(
        `#${s.planned.number} is already being handed over; try again once it has been`,
      );
      expect(s.board.services.tasks.summary(s.planned.id).runOn).toBe(s.machine.id);
    }
    await going;
    expect(holdOf(s, s.planned.id)).toMatchObject({ machineId: s.machine.id });
  });

  it("never has the machine give up the copy of a task two hand-overs sent at once", async () => {
    const s = await setup();
    const { fleetSync } = s.board.integrations;
    const first = fleetSync.handOver(s.planned.id, s.machine.id, "user");
    expect(fleetSync.handingOver(s.planned.id)).toBe(true);
    // Sail leaves the task alone meanwhile, though nothing holds it yet.
    const automation = s.board.services.sail.automations().find((a) => a.key === SAIL_START_PLANNED)!;
    const candidate = { dedupeKey: "x", summary: "start", taskId: s.planned.id };
    const placement = boardPlacement(
      () => s.board.services,
      () => true,
      (id) => fleetSync.handingOver(id),
    );
    expect(holdOf(s, s.planned.id)).toBeNull();
    expect(placement.owns(candidate, automation)).toBe(false);
    expect(placement.owns({ ...candidate, taskId: s.backlog.id }, automation)).toBe(true);
    await expect(fleetSync.handOver(s.planned.id, s.machine.id, "sail")).rejects.toThrow(
      "is already being handed over",
    );
    await first;
    expect(fleetSync.handingOver(s.planned.id)).toBe(false);
    expect(s.net.sent.filter((r) => r.method === "DELETE")).toEqual([]);
    expect(s.runner.services.workingCopies.role(s.planned.id)).toBe("held");
  });
});

describe("a T3 Code thread on a Backlog task, once the machine's T3 Code can start it", () => {
  function unit(launchFails: boolean, repositoryOnly?: { inCloud: boolean }) {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create(
      repositoryOnly
        ? { title: "App", repository: "github.com/acme/app" }
        : { title: "App", workspaceRoot: "/work/app" },
    );
    const engine = s.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "ssh", target: "engine", port: null, remotePort: 4318 }],
    });
    const task = s.tasks.create({ projectId: project.id, title: "Shape it" });
    s.tasks.setRunOn(task.id, engine.id, "user");
    const calls: string[] = [];
    const launchOn = createLaunchHandOver({
      services: () => s,
      fleet: () => ({
        list: () =>
          ({
            machines: [{ id: engine.id, connection: "connected", t3: { state: "connected", detail: null } }],
          }) as never,
        can: () => true,
        checkouts: () => (repositoryOnly ? ([{ projectId: project.id, state: "not-set-up" }] as never) : null),
        request: async () => new Response(null, { status: 404 }),
      }),
      inCloud: repositoryOnly?.inCloud ?? false,
      sync: () => ({
        handingOver: () => false,
        handOver: async (_id, _machine, _actor, opts) => {
          calls.push(`handOver${opts?.alone ? " alone" : ""}`);
          return {} as never;
        },
        handOverDependents: async () => void calls.push("dependents"),
        pullBack: async () => ({}) as never,
        release: async () => {
          calls.push("release");
          return {} as never;
        },
      }),
      remote: () => ({ t3Before: async () => ({}) }),
      runGit: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    const launched = launchOn.around(task.id, "t3", "user", async () => {
      calls.push("launch");
      if (launchFails) throw new Error("engine isn't a project in T3 Code");
      return "thread";
    });
    return { launched, calls };
  }

  it("hands the task over alone, starts the thread there, then sends what it blocks", async () => {
    const { launched, calls } = unit(false);
    await expect(launched).resolves.toBe("thread");
    expect(calls).toEqual(["handOver alone", "launch", "dependents"]);
  });

  it("needs the project's folder there for a project known by its repository, only on a board in the cloud", async () => {
    await expect(unit(false, { inCloud: true }).launched).rejects.toThrow("App isn't set up on engine");
    await expect(unit(false, { inCloud: false }).launched).resolves.toBe("thread");
  });

  it("refuses a second launch while the first is still starting, even once the task is held", async () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const engine = s.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "ssh", target: "engine", port: null, remotePort: 4318 }],
    });
    const task = s.tasks.create({ projectId: project.id, title: "Shape it" });
    s.tasks.setRunOn(task.id, engine.id, "user");
    let held = false;
    let finish: () => void = () => {};
    const launchOn = createLaunchHandOver({
      // Once handed over, the task reads as held, so it has no target any more.
      services: () =>
        ({
          ...s,
          tasks: { ...s.tasks, summary: (id: string) => ({ ...s.tasks.summary(id), hold: held ? {} : null }) },
        }) as never,
      fleet: () => ({
        list: () => ({ machines: [{ id: engine.id, connection: "connected", t3: null }] }) as never,
        can: () => true,
        checkouts: () => null,
        request: async () => new Response(null, { status: 404 }),
      }),
      sync: () => ({
        handingOver: () => false,
        handOver: async () => {
          held = true;
          return {} as never;
        },
        handOverDependents: async () => {},
        pullBack: async () => ({}) as never,
        release: async () => ({}) as never,
      }),
      remote: () => ({ t3Before: async () => ({}) }),
      runGit: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    const first = launchOn.around(task.id, "session", "user", () => new Promise<void>((r) => (finish = r)));
    await new Promise((r) => setTimeout(r, 0));
    await expect(launchOn.around(task.id, "session", "user", async () => {})).rejects.toThrow(
      "A session is already starting",
    );
    finish();
    await first;
    // Once it has started, the next session goes the held route as usual.
    await expect(launchOn.around(task.id, "session", "user", async () => "next")).resolves.toBe("next");
  });

  it("takes the task back when the thread doesn't start there", async () => {
    const { launched, calls } = unit(true);
    await expect(launched).rejects.toThrow("engine isn't a project in T3 Code. #1 was taken back from engine.");
    expect(calls).toEqual(["handOver alone", "launch", "release"]);
  });
});
