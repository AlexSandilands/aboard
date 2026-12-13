import type { MoveCheck, StartSessionResult, TaskCodeState } from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { LaunchSpec } from "../terminal.ts";
import { createLaunchHandOver } from "./launchOn.ts";
import type { SpawnSsh } from "./ssh.ts";

// Moving a started task for a session that writes code (#234, ADR 0020): the board checks the machine with the code,
// then pulls the task back from it and hands it to the new one before the session starts.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const ROUTES = [{ kind: "ssh" as const, target: "engine", port: null, remotePort: 4318 }];
const CLEAN: TaskCodeState = { branch: "aboard/1-abc", unpushed: [], dirty: [] };

/** A started task, on the board or held by "engine", with fake machines and a recording sync. */
function unit(opts: {
  heldBy?: "engine";
  connected?: boolean;
  codeState?: TaskCodeState;
  canCodeState?: boolean;
  busyLink?: "here" | "engine";
}) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const engine = s.machines.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
  const devbox = s.machines.add({ instanceId: randomUUID(), name: "devbox", routes: ROUTES });
  const task = s.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN });
  s.tasks.move(task.id, { status: "in_progress" }, "user");
  let held: string | null = null;
  if (opts.heldBy) {
    const sent = s.holds.prepare(task.id, engine.id, null);
    s.holds.confirm(task.id, engine.id, sent.state, 0, "user");
    held = engine.id;
  }
  const calls: string[] = [];
  const requested: string[] = [];
  const busy = opts.busyLink
    ? [
        {
          id: "l1",
          kind: "agent_session",
          taskId: task.id,
          ref: {
            harness: "claude-code",
            sessionId: randomUUID(),
            cwd: "/w/1",
            ...(opts.busyLink === "engine"
              ? { machine: { id: s.machines.get(engine.id).instanceId, name: "engine" } }
              : {}),
          },
          snapshot: { status: "busy" },
          createdAt: new Date().toISOString(),
        },
      ]
    : [];
  const services = () =>
    ({
      ...s,
      tasks: {
        ...s.tasks,
        summary: (id: string) => {
          const summary = s.tasks.summary(id);
          return { ...summary, links: [...summary.links, ...busy] };
        },
      },
    }) as never;
  const launchOn = createLaunchHandOver({
    services,
    machines: () => ({
      list: () =>
        ({
          machines: [engine, devbox].map((m) => ({
            id: m.id,
            connection: m.id === engine.id && opts.connected === false ? "unreachable" : "connected",
            t3: { state: "connected", detail: null },
          })),
        }) as never,
      can: (_id, capability) => (capability === "codeState" ? (opts.canCodeState ?? true) : true),
      checkouts: () => null,
      request: async (_id, path) => {
        requested.push(path);
        return new Response(JSON.stringify(opts.codeState ?? CLEAN), { status: 200 });
      },
    }),
    sync: () => ({
      handingOver: () => false,
      handOver: async (_id, machineId, _actor, o) => {
        calls.push(`handOver ${machineId === engine.id ? "engine" : "devbox"}${o?.alone ? " alone" : ""}`);
        return {} as never;
      },
      handOverDependents: async () => void calls.push("dependents"),
      release: async () => ({}) as never,
      pullBack: async () => {
        calls.push("pullBack");
        return {} as never;
      },
    }),
    remote: () => ({ t3Before: async () => ({}) }),
    // The board's checkout isn't there: nothing here can be unpushed.
    runGit: async () => ({ code: 128, stdout: "", stderr: "not a git repository" }),
  });
  const launch = () =>
    launchOn.around(
      task.id,
      "session",
      "user",
      async () => {
        calls.push("launch");
        return "started";
      },
      undefined,
      held ? "here" : devbox.id,
    );
  return { launchOn, task, engine, devbox, calls, requested, launch, held };
}

describe("moving a started task for a session that writes code", () => {
  it("hands a task started here to the machine picked, then starts the session there", async () => {
    const { launchOn, task, devbox, calls } = unit({});
    const check = await launchOn.moveCheck(task.id, devbox.id, "session");
    expect(check).toMatchObject({ from: { machineId: null, name: "this machine" }, to: { name: "devbox" } });
    expect(check.refusal).toBeNull();
    expect(launchOn.target(task.id, devbox.id)).toMatchObject({ name: "devbox" });
    await expect(
      launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), undefined, devbox.id),
    ).resolves.toBeUndefined();
    // Not what it blocks: a move is for this session.
    expect(calls).toEqual(["handOver devbox alone", "launch"]);
  });

  it("pulls a held task back for a session here, after asking its machine what isn't pushed", async () => {
    const { launch, calls, requested, task } = unit({ heldBy: "engine" });
    await expect(launch()).resolves.toBe("started");
    expect(calls).toEqual(["pullBack", "launch"]);
    expect(requested).toEqual([`/machine/tasks/${encodeURIComponent(task.id)}/code`]);
  });

  it("checks the launch here before pulling a held task back for it", async () => {
    const { launchOn, task, calls } = unit({ heldBy: "engine" });
    const refused = () => {
      throw new Error("Claude Code isn't installed");
    };
    await expect(
      launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), refused, "here"),
    ).rejects.toThrow("Claude Code isn't installed");
    expect(calls).toEqual([]);
  });

  it("pulls a held task back and hands it to the other machine", async () => {
    const { launchOn, task, devbox, calls } = unit({ heldBy: "engine" });
    await launchOn.around(task.id, "t3", "user", async () => void calls.push("launch"), undefined, devbox.id);
    expect(calls).toEqual(["pullBack", "handOver devbox alone", "launch"]);
  });

  it("does nothing more when the pick is where the code already is", async () => {
    const { launchOn, task, engine, calls } = unit({ heldBy: "engine" });
    expect(launchOn.move(task.id, engine.id)).toBeNull();
    const check = await launchOn.moveCheck(task.id, engine.id, "session");
    expect(check.refusal).toBeNull();
    await launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), undefined, engine.id);
    expect(calls).toEqual(["launch"]);
  });

  it("refuses while the machine with the code has commits that aren't pushed", async () => {
    const { launchOn, task, launch, calls } = unit({
      heldBy: "engine",
      codeState: { branch: "aboard/1-abc", unpushed: [{ branch: "aboard/1-abc", commits: 2 }], dirty: [] },
    });
    const check: MoveCheck = await launchOn.moveCheck(task.id, "here", "session");
    expect(check.refusal).toEqual({
      reason: "unpushed",
      headline: "2 commits on engine aren't pushed.",
      detail: "Push aboard/1-abc there first, then start again.",
    });
    await expect(launch()).rejects.toThrow("2 commits on engine aren't pushed.");
    expect(calls).toEqual([]);
  });

  it("refuses while it has changes that aren't committed", async () => {
    const { launch, calls } = unit({
      heldBy: "engine",
      codeState: { branch: null, unpushed: [], dirty: [{ path: "/w/1", branch: "aboard/1-abc", files: 3 }] },
    });
    await expect(launch()).rejects.toThrow("engine has uncommitted changes on aboard/1-abc.");
    expect(calls).toEqual([]);
  });

  it("refuses while an agent is at work where the code is, and not for one left on another machine", async () => {
    const atWork = unit({ heldBy: "engine", busyLink: "engine" });
    await expect(atWork.launch()).rejects.toThrow(/An agent is still working on #\d+ on engine/);
    // A busy session the board started before the task went to engine isn't the task's agent there.
    const leftBehind = unit({ heldBy: "engine", busyLink: "here" });
    await expect(leftBehind.launch()).resolves.toBe("started");
  });

  it("refuses when the machine with the code can't be reached, offering to take it back", async () => {
    const { launchOn, task, calls, requested } = unit({ heldBy: "engine", connected: false });
    const check = await launchOn.moveCheck(task.id, "here", "session");
    expect(check.refusal).toMatchObject({
      reason: "offline",
      headline: "engine can't be reached, so its work can't be checked.",
    });
    expect(requested).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses a machine too old to say what is pushed", async () => {
    const { launchOn, task } = unit({ heldBy: "engine", canCodeState: false });
    const check = await launchOn.moveCheck(task.id, "here", "session");
    expect(check.refusal).toMatchObject({ reason: "outdated" });
  });

  it("doesn't move a task that hasn't started: Run on decides that", () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const engine = s.machines.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
    const task = s.tasks.create({ projectId: project.id, title: "Shape it" });
    const launchOn = createLaunchHandOver({
      services: () => s,
      machines: () => ({
        list: () => ({ machines: [] }) as never,
        can: () => true,
        checkouts: () => null,
        request: async () => new Response(),
      }),
      sync: () => ({}) as never,
      remote: () => ({ t3Before: async () => ({}) }),
      runGit: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(launchOn.move(task.id, engine.id)).toBeNull();
  });
});

describe("moving a started task between a board and a runner", () => {
  async function setup(runnerGit?: (args: string[], cwd: string) => void) {
    const spawned: LaunchSpec[] = [];
    const spawn: SpawnSsh = () => ({
      onStdout: (listener) => queueMicrotask(() => listener("checked\n")),
      onStderr: () => {},
      exit: new Promise((resolve) => setTimeout(() => resolve({ code: 0 }), 0)),
      kill: () => {},
    });
    const pair = await createBoardAndRunner({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      board: {
        machines: { spawn },
        terminalHost: () => ({ platform: "linux", env: {}, readFile: () => null, which: () => "/usr/bin/xterm" }),
        spawnTerminal: (spec) => {
          spawned.push(spec);
          return Promise.resolve();
        },
      },
      ...(runnerGit
        ? {
            runner: {
              autopilotGit: async (args: string[], cwd: string) => {
                runnerGit(args, cwd);
                return { code: 0, stdout: "", stderr: "" };
              },
            },
          }
        : {}),
    });
    stops.push(pair.stop);
    const { board } = pair;
    const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = board.services.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN });
    board.services.tasks.move(task.id, { status: "in_progress" }, "user");
    return { ...pair, task, spawned };
  }

  const workSession = (moveTo: string) => ({
    harness: "claude-code",
    mode: "work",
    prompt: "Build it",
    model: null,
    workspace: { mode: "new_worktree", baseRef: "main" },
    moveTo,
  });

  it("moves a task started here to engine, and the session opens there", async () => {
    const { board, machine, task, spawned } = await setup();
    const check = await board.request(`/api/tasks/${task.id}/move?to=${machine.id}`);
    expect(((await check.json()) as MoveCheck).refusal).toBeNull();
    const options = await board.request(`/api/tasks/${task.id}/session-launch-options?on=${machine.id}`);
    expect(await options.json()).toMatchObject({ machine: { name: "engine" } });

    // In engine's checkout: the test's runner has no git repository to make a worktree in.
    const res = await board.request(`/api/tasks/${task.id}/sessions`, {
      method: "POST",
      json: { ...workSession(machine.id), workspace: { mode: "current" } },
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({ launched: true, error: null });
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(JSON.stringify(spawned.at(-1))).toContain("tmux new-session -A");
  });

  it("asks engine what isn't pushed before moving the task away from it", async () => {
    const { board, runner, machine, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    // What the runner's worktrees hold, as its route answers.
    runner.integrations.runnerHost.release.codeState = async () => ({
      branch: "aboard/1-abc",
      unpushed: [{ branch: "aboard/1-abc", commits: 1 }],
      dirty: [],
    });
    const check = (await (await board.request(`/api/tasks/${task.id}/move?to=here`)).json()) as MoveCheck;
    expect(check).toMatchObject({
      from: { machineId: machine.id, name: "engine" },
      to: { machineId: null, name: "this machine" },
      branch: "aboard/1-abc",
      refusal: { reason: "unpushed", headline: "1 commit on engine isn't pushed." },
    });
    const res = await board.request(`/api/tasks/${task.id}/sessions`, { method: "POST", json: workSession("here") });
    expect(res.status).toBe(409);
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
  });

  it("doesn't move the task for a planning session", async () => {
    const { board, machine, task } = await setup();
    const planning = { ...workSession(machine.id), mode: "plan", workspace: { mode: "current" } };
    await board.request(`/api/tasks/${task.id}/sessions`, { method: "POST", json: planning });
    expect(board.services.holds.get(task.id)).toBeNull();
  });

  const thread = (moveTo: string, extra: Record<string, unknown> = {}) => ({
    prompt: "Build it",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
    runtimeMode: "full-access" as const,
    workspace: { mode: "current" as const },
    moveTo,
    ...extra,
  });

  it("doesn't move a task in Review for a follow-up thread, which asks about the work", async () => {
    const { board, machine, task } = await setup();
    board.services.tasks.move(task.id, { status: "review" }, "user");
    // The board's T3 Code isn't running in the test: the thread fails here, and nothing was moved for it.
    await expect(
      board.integrations.startT3Thread(task.id, thread(machine.id, { followUp: true }), "user"),
    ).rejects.toThrow("T3 Code");
    expect(board.services.holds.get(task.id)).toBeNull();
    expect(board.services.tasks.detail(task.id).events.map((e) => e.type)).not.toContain("handed_over");
  });

  it("checks this machine's T3 Code before pulling a task back for a thread here", async () => {
    const { board, machine, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await expect(board.integrations.startT3Thread(task.id, thread("here"), "user")).rejects.toThrow(
      "T3 Code isn't running on this machine",
    );
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
  });

  it("has the machine fetch origin before it starts a thread from origin's copy of the task's branch", async () => {
    const calls: string[] = [];
    const { board, runner, machine, task } = await setup((args) => calls.push(args.join(" ")));
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    const input = thread(machine.id, {
      workspace: { mode: "new_worktree", baseRef: "origin/aboard/1-abc", startFromOrigin: false },
    });
    delete (input as { moveTo?: string }).moveTo;
    // Its T3 Code isn't running in the test, so the thread itself fails, after the fetch.
    await expect(
      runner.integrations.runnerHost.interactive.t3({ op: "start", taskId: task.id, input, actor: "user" }),
    ).rejects.toThrow("T3 Code");
    expect(calls).toContain("fetch --quiet origin");
  });

  it("reads this machine's own T3 Code for a thread that moves a held task here, not the holder's", async () => {
    const { board, machine, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    // Neither T3 Code runs in the test, so each says so in its own words: the holder's answer comes "On engine".
    const error = await board.integrations.t3LaunchOptions(task.id, undefined, "here").catch((e: unknown) => e);
    expect(String(error)).toContain("T3 Code is not running");
    expect(String(error)).not.toContain("engine");
  });
});
