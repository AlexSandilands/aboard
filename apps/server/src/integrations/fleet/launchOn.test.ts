import { type StartSessionResult, type StartT3ThreadInput } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { LaunchSpec } from "../terminal.ts";
import type { ProcessAnswer } from "./detachedSessions.ts";
import { createLaunchHandOver } from "./launchOn.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";

// Hand-over at launch (ADR 0020): a session from the hand-off window on a Backlog task set to run on a machine hands
// the task there first, then starts through the routes a held task's sessions take: detached in tmux there.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** The machine's processes: a login shell that finds tmux and claude, and tmux with no session until one starts. */
function machineProcesses() {
  const ran: Array<{ file: string; args: readonly string[] }> = [];
  const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
    ran.push({ file, args });
    const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
    if (file === "sh") return ok("tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude");
    const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
    return tmux[0] === "has-session" ? Promise.resolve({ code: 1, stdout: "", stderr: "no session" }) : ok();
  };
  return { ran, run };
}

/** A board and an "engine" runner. */
async function setup() {
  const spawned: LaunchSpec[] = [];
  const machineSide = machineProcesses();
  const pair = await createBoardAndRunner({
    runner: { detachedSessions: { platform: "linux", run: machineSide.run } },
    board: {
      terminalHost: () => ({
        platform: "linux",
        env: {},
        readFile: () => null,
        which: () => "/usr/bin/xterm",
      }),
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return Promise.resolve();
      },
    },
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({
    title: "App",
    repository: remote,
  });
  // The user chooses the project's folder on the machine first (ADR 0019).
  await pair.setUpFor({
    id: project.id,
    title: "App",
    remote,
    remoteUrl: `https://${remote}`,
  });
  await board.integrations.fleet.check(machine.id);
  // The owner makes the tasks, which approves them, and starts sessions from their signed-in browser.
  const { backlog, planned } = asOwner(() => {
    const made = {
      backlog: board.services.tasks.create({
        projectId: project.id,
        title: "Shape it",
      }),
      planned: board.services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    };
    for (const task of Object.values(made)) board.services.tasks.setRunOn(task.id, machine.id, "user");
    return made;
  });
  const owner = (await signInBrowser(board)).request;
  /** The sessions started on the machine. */
  const startedThere = () => machineSide.ran.filter((r) => r.args.includes("new-session"));
  return { ...pair, backlog, planned, spawned, startedThere, owner };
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
    const { board, backlog, machine, spawned, startedThere, owner } = await setup();
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
    // The dialog's options are the machine's, as for a task it holds.
    const options = await owner(`/api/tasks/${backlog.id}/session-launch-options`);
    expect(await options.json()).toMatchObject({
      machine: { name: "engine" },
      taskBranches: [],
    });

    const res = await owner(`/api/tasks/${backlog.id}/sessions`, {
      method: "POST",
      json: planSession,
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({
      launched: true,
      error: null,
    });

    expect(board.services.holds.get(backlog.id)).toMatchObject({
      machineId: machine.id,
    });
    // Detached there in tmux: no terminal opens here.
    expect(startedThere()).toHaveLength(1);
    expect(spawned).toEqual([]);
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session");
    expect(link?.kind === "agent_session" && link.ref.machine?.name).toBe("engine");
    // Still in Backlog: planning it moves it on, there.
    expect(board.services.tasks.summary(backlog.id).status).toBe("backlog");
  });

  it("stops saying the machine's session runs once the task is taken back, since nothing reports it any more", async () => {
    const { board, backlog, owner } = await setup();
    const res = await owner(`/api/tasks/${backlog.id}/sessions`, {
      method: "POST",
      json: planSession,
    });
    expect(res.status).toBe(201);
    const link = board.services.tasks.detail(backlog.id).links.find((l) => l.kind === "agent_session")!;
    board.services.links.setSnapshot(link.id, {
      status: "input",
      inApp: false,
      lastActivityAt: "2026-01-01",
    });
    board.services.notifications.notify({
      kind: "session_waiting",
      taskId: backlog.id,
      title: "Session waiting for input",
      body: "",
      dedupeKey: `session:${link.kind === "agent_session" ? `${link.ref.harness}:${link.ref.sessionId}` : ""}:input:2026-01-01`,
    });
    board.services.holds.unplace(backlog.id, "user", { forced: true });
    // What it said of the wait is over too.
    expect(board.services.notifications.list({ kind: "session_waiting" }).items[0]?.readAt).not.toBeNull();
    const after = board.services.tasks.detail(backlog.id).links.find((l) => l.id === link.id);
    expect(after?.kind === "agent_session" && after.snapshot).toEqual({
      status: "unknown",
      inApp: false,
    });
  });

  it("isn't handed over to a machine whose T3 Code can't start the thread", async () => {
    const { board, backlog } = await setup();
    const start: StartT3ThreadInput = {
      prompt: "Plan it",
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        options: [],
      },
      runtimeMode: "full-access",
      workspace: { mode: "current" },
    };
    // The runner's T3 Code isn't running in the test.
    await expect(asOwner(() => board.integrations.startT3Thread(backlog.id, start, "user"))).rejects.toThrow(
      "T3 Code isn't running on engine",
    );
    await expect(asOwner(() => board.integrations.t3LaunchOptions(backlog.id))).rejects.toThrow(
      "T3 Code isn't running on engine",
    );
    expect(board.services.holds.get(backlog.id)).toBeNull();
  });

  it("answers the machine's T3 options for a project it has, by the board's id", async () => {
    const { board, runner, machine, planned, backlog, setUpFor } = await setup();
    const project = board.services.projects.get(backlog.projectId);
    // The runner has the project once work on one of its tasks came with it (ADR 0042).
    await board.integrations.fleetSync.handOver(planned.id, machine.id, "user");
    await setUpFor((await board.integrations.remoteWork.carried(planned.id, machine.id)).project);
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
  it("refuses a second launch while one is handing the task over", async () => {
    const { board, backlog, machine, owner } = await setup();
    const send = () =>
      owner(`/api/tasks/${backlog.id}/sessions`, {
        method: "POST",
        json: planSession,
      });
    const [first, second] = await Promise.all([send(), send()]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const refused = first.status === 409 ? first : second;
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(
      "A session is already starting",
    );
    expect(board.services.holds.get(backlog.id)).toMatchObject({
      machineId: machine.id,
    });
  });

  it("hands nothing over for a session the machine would refuse anyway", async () => {
    const { board, backlog, owner } = await setup();
    const res = await owner(`/api/tasks/${backlog.id}/sessions`, {
      method: "POST",
      json: {
        ...planSession,
        workspace: {
          mode: "existing_worktree",
          worktreePath: "/w/x",
          branch: "x",
        },
      },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "a session there starts in a new worktree or in its checkout",
    );
    expect(board.services.tasks.detail(backlog.id).events.map((e) => e.type)).not.toContain("handed_over");
  });

  it("goes the same way for a custom hand-off that starts a session", async () => {
    const { board, backlog, machine, owner } = await setup();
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
    const res = await owner(`/api/tasks/${backlog.id}/custom-handoffs/shape`, {
      method: "POST",
      json: {},
    });
    expect(res.status).toBe(201);
    expect(board.services.holds.get(backlog.id)).toMatchObject({
      machineId: machine.id,
    });
  });
});

describe("a session on a Planned task set to run on a machine", () => {
  it("is handed over at launch too: Cortex has nowhere else to start it", async () => {
    const { board, planned, machine, owner } = await setup();
    const options = await owner(`/api/tasks/${planned.id}/session-launch-options`);
    expect(((await options.json()) as { machine: unknown }).machine).toMatchObject({ name: "engine" });
    const res = await owner(`/api/tasks/${planned.id}/sessions`, {
      method: "POST",
      json: planSession,
    });
    expect(res.status).toBe(201);
    expect(board.services.holds.get(planned.id)).toMatchObject({
      machineId: machine.id,
    });
  });
});

describe("picking a machine in the task's panel (ADR 0023)", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const pick = (s: Setup, taskId: string, runOn: string | null, handOver = true) =>
    s.owner(`/api/tasks/${taskId}/run-on`, {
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

  it("keeps the task here with the flag too, until it starts, so the pick can change until then", async () => {
    const s = await setup();
    s.board.services.tasks.setRunOn(s.backlog.id, null, "user");
    expect((await pick(s, s.backlog.id, s.machine.id)).status).toBe(200);
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe(s.machine.id);
    expect((await pick(s, s.planned.id, s.machine.id)).status).toBe(200);
    for (const task of [s.backlog, s.planned]) expect(holdOf(s, task.id)).toBeNull();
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
    s.board.services.projects.update(s.backlog.projectId, {
      runOn: s.machine.id,
    });
    expect((await pick(s, s.backlog.id, null)).status).toBe(200);
    // It goes there when it starts, not before.
    expect(holdOf(s, s.backlog.id)).toBeNull();
    const options = await s.owner(`/api/tasks/${s.backlog.id}/session-launch-options`);
    expect(((await options.json()) as { machine: unknown }).machine).toMatchObject({ name: "engine" });
  });

  it("is refused, and saves nothing, while a session is starting on the task", async () => {
    const s = await setup();
    // Held at the hand-over, so the pick comes while the launch is starting, whichever request the server reads first.
    const sync = s.board.integrations.fleetSync;
    const handOver = sync.handOver.bind(sync);
    let reached!: () => void;
    const atHandOver = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(sync, "handOver").mockImplementation(async (...args) => {
      reached();
      await released;
      return handOver(...args);
    });
    const launch = s.owner(`/api/tasks/${s.backlog.id}/sessions`, {
      method: "POST",
      json: planSession,
    });
    await atHandOver;
    const during = await pick(s, s.backlog.id, "here");
    release();
    spy.mockRestore();
    expect(during.status).toBe(409);
    expect(await errorOf(during)).toContain("A session is already starting");
    expect((await launch).status).toBe(201);
    expect(s.board.services.tasks.summary(s.backlog.id).runOn).toBe(s.machine.id);
  });
});

describe("a T3 Code thread on a Backlog task, once the machine's T3 Code can start it", () => {
  function unit(launchFails: boolean, notSetUp = false) {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const engine = s.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "socket" as const, deviceId: "device-1" }],
    });
    const task = s.tasks.create({ projectId: project.id, title: "Shape it" });
    s.tasks.setRunOn(task.id, engine.id, "user");
    const calls: string[] = [];
    const launchOn = createLaunchHandOver({
      services: () => s,
      fleet: () => ({
        list: () =>
          ({
            machines: [
              {
                id: engine.id,
                connection: "connected",
                t3: { state: "connected", detail: null },
              },
            ],
          }) as never,
        can: () => true,
        checkouts: () => [{ projectId: project.id, state: notSetUp ? "not-set-up" : "ready" }] as never,
        request: async () => new Response(null, { status: 404 }),
      }),
      inCloud: true,
      sync: () => ({
        handingOver: () => false,
        handOver: async () => {
          calls.push("handOver");
          return {} as never;
        },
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

  it("hands the task over, then starts the thread there", async () => {
    const { launched, calls } = unit(false);
    await expect(launched).resolves.toBe("thread");
    expect(calls).toEqual(["handOver", "launch"]);
  });

  it("needs the project's folder there", async () => {
    const { launched, calls } = unit(false, true);
    await expect(launched).rejects.toThrow("App isn't set up on engine");
    expect(calls).toEqual([]);
  });

  it("refuses a second launch while the first is still starting, even once the task is held", async () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const engine = s.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: [{ kind: "socket" as const, deviceId: "device-2" }],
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
          tasks: {
            ...s.tasks,
            summary: (id: string) => ({
              ...s.tasks.summary(id),
              hold: held ? {} : null,
            }),
          },
        }) as never,
      fleet: () => ({
        list: () =>
          ({
            machines: [{ id: engine.id, connection: "connected", t3: null }],
          }) as never,
        can: () => true,
        checkouts: () => null,
        request: async () => new Response(null, { status: 404 }),
      }),
      inCloud: true,
      sync: () => ({
        handingOver: () => false,
        handOver: async () => {
          held = true;
          return {} as never;
        },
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
    expect(calls).toEqual(["handOver", "launch", "release"]);
  });
});
