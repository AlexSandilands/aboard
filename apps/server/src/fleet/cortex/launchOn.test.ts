import { type StartSessionResult } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { LaunchSpec } from "../../integrations/terminal.ts";
import type { ProcessAnswer } from "../runner/detachedSessions.ts";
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
      detached: { machine: machine.name },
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
});

describe("picking a machine in the task's panel (ADR 0023)", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const pick = (s: Setup, taskId: string, runOn: string | null, handOver = true) =>
    s.owner(`/api/tasks/${taskId}/run-on`, {
      method: "PUT",
      json: { runOn, ...(handOver ? { handOver } : {}) },
    });
  const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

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
        machine: () => ({ connection: "connected", t3: { state: "connected", detail: null } }) as never,
        can: () => true,
        checkouts: () => [{ projectId: project.id, state: notSetUp ? "not-set-up" : "ready" }] as never,
        request: async () => new Response(null, { status: 404 }),
      }),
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
        machine: () => ({ connection: "connected", t3: null }) as never,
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
