import type { MoveCheck, StartSessionResult } from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import type { LaunchSpec } from "../integrations/terminal.ts";
import type { ProcessAnswer } from "./runner/detachedSessions.ts";
import { createLaunchHandOver } from "./cortex/launchOn.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";

// Moving a started task for a session that writes code (#234, ADR 0020): the board checks what of the task's code
// here isn't pushed, then hands it to the new machine before the session starts. A machine keeps no copy of a task to
// say what of it is pushed (ADR 0042), so a task is never moved away from one.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const ROUTES = [{ kind: "socket" as const, deviceId: "device-engine" }];

/**
 * A started task, on Cortex or held by "engine", with fake machines and a recording sync. Cortex has no checkout of
 * its own, so nothing of the task's code is ever unpushed here.
 */
function unit(opts: { heldBy?: "engine"; connected?: boolean; busyLink?: "engine" | "devbox" }) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({
    title: "App",
    repository: "github.com/acme/app",
  });
  const engine = s.fleet.add({
    instanceId: randomUUID(),
    name: "engine",
    routes: ROUTES,
  });
  const devbox = s.fleet.add({
    instanceId: randomUUID(),
    name: "devbox",
    routes: ROUTES,
  });
  // The owner's task, approved as they make it.
  const task = asOwner(() => {
    const made = s.tasks.create({
      projectId: project.id,
      title: "Build it",
      plan: PLAN,
    });
    s.tasks.move(made.id, { status: "in_progress" }, "user");
    if (opts.heldBy) s.holds.place(made.id, engine.id, "user");
    return made;
  });
  const held: string | null = opts.heldBy ? engine.id : null;
  const calls: string[] = [];
  const requested: string[] = [];
  const link = (kind: string, ref: unknown, snapshot: unknown) => ({
    id: randomUUID(),
    kind,
    taskId: task.id,
    ref,
    snapshot,
    createdAt: new Date().toISOString(),
  });
  const links = opts.busyLink
    ? [
        link(
          "agent_session",
          {
            harness: "claude-code",
            sessionId: randomUUID(),
            cwd: "/w/1",
            machine: {
              id: s.fleet.get(opts.busyLink === "engine" ? engine.id : devbox.id).instanceId,
              name: opts.busyLink,
            },
          },
          { status: "busy" },
        ),
      ]
    : [];
  const services = () =>
    ({
      ...s,
      tasks: {
        ...s.tasks,
        summary: (id: string) => {
          const summary = s.tasks.summary(id);
          return { ...summary, links: [...summary.links, ...links] };
        },
      },
    }) as never;
  const launchOn = createLaunchHandOver({
    services,
    fleet: () => ({
      list: () =>
        ({
          machines: [engine, devbox].map((m) => ({
            id: m.id,
            connection: m.id === engine.id && opts.connected === false ? "unreachable" : "connected",
            t3: { state: "connected", detail: null },
          })),
        }) as never,
      can: () => true,
      checkouts: () => null,
      request: async (_id, path) => {
        requested.push(path);
        return new Response(null, { status: 404 });
      },
    }),
    sync: () => ({
      handingOver: () => false,
      handOver: async (_id, machineId) => {
        calls.push(`handOver ${machineId === engine.id ? "engine" : "devbox"}`);
        return {} as never;
      },
      release: async () => ({}) as never,
      pullBack: async () => {
        calls.push("pullBack");
        return {} as never;
      },
    }),
    remote: () => ({ t3Before: async () => ({}) }),
    runGit: async () => ({
      code: 128,
      stdout: "",
      stderr: "not a git repository",
    }),
  });
  const launch = (kind: "session" | "t3" = "session", moveTo = held ? "here" : devbox.id) =>
    launchOn.around(
      task.id,
      kind,
      "user",
      async () => {
        calls.push("launch");
        return "started";
      },
      undefined,
      moveTo,
    );
  return { launchOn, task, engine, devbox, calls, requested, launch, held };
}

describe("moving a started task for a session that writes code", () => {
  it("hands a task started here to the machine picked, then starts the session there", async () => {
    const { launchOn, task, devbox, calls } = unit({});
    const check = await launchOn.moveCheck(task.id, devbox.id, "session");
    expect(check).toMatchObject({
      from: { machineId: null, name: "this machine" },
      to: { name: "devbox" },
    });
    expect(check.refusal).toBeNull();
    expect(launchOn.target(task.id, devbox.id)).toMatchObject({
      name: "devbox",
    });
    await expect(
      launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), undefined, devbox.id),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["handOver devbox", "launch"]);
  });

  it("refuses to move a held task away from its machine, here or to another, which has no copy to check", async () => {
    const { launchOn, task, devbox, launch, calls, requested } = unit({
      heldBy: "engine",
    });
    const check = await launchOn.moveCheck(task.id, "here", "session");
    expect(check).toMatchObject({
      from: { machineId: expect.any(String), name: "engine" },
      to: { machineId: null, name: "this machine" },
      refusal: {
        reason: "destination",
        headline: `#${task.number} runs on engine.`,
        detail: expect.stringContaining("Reassign it from the task's panel first"),
      },
    });
    await expect(launch()).rejects.toThrow(`#${task.number} runs on engine.`);
    await expect(launch("t3", devbox.id)).rejects.toThrow(`#${task.number} runs on engine.`);
    // Nothing was pulled back or handed over, and the machine wasn't asked.
    expect(calls).toEqual([]);
    expect(requested).toEqual([]);
  });

  it("does nothing more when the pick is where the code already is", async () => {
    const { launchOn, task, engine, calls } = unit({ heldBy: "engine" });
    expect(launchOn.move(task.id, engine.id)).toBeNull();
    const check = await launchOn.moveCheck(task.id, engine.id, "session");
    expect(check.refusal).toBeNull();
    await launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), undefined, engine.id);
    expect(calls).toEqual(["launch"]);
  });

  it("refuses while an agent is at work where the code is, and not for one left on another machine", async () => {
    const atWork = unit({ heldBy: "engine", busyLink: "engine" });
    await expect(atWork.launch()).rejects.toThrow(/An agent is still working on #\d+ on engine/);
    // A busy session on devbox from before the task went to engine isn't the task's agent there: what refuses the
    // move is that it goes by a reassign.
    const leftBehind = unit({ heldBy: "engine", busyLink: "devbox" });
    await expect(leftBehind.launch()).rejects.toThrow(/#\d+ runs on engine/);
  });

  it("refuses when the machine with the code can't be reached, offering to take it back", async () => {
    const { launchOn, task, calls, requested } = unit({
      heldBy: "engine",
      connected: false,
    });
    const check = await launchOn.moveCheck(task.id, "here", "session");
    expect(check.refusal).toMatchObject({
      reason: "offline",
      headline: "engine can't be reached, so its work can't be checked.",
    });
    expect(requested).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("doesn't move a task that hasn't started: Run on decides that", () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const engine = s.fleet.add({
      instanceId: randomUUID(),
      name: "engine",
      routes: ROUTES,
    });
    const task = s.tasks.create({ projectId: project.id, title: "Shape it" });
    const launchOn = createLaunchHandOver({
      services: () => s,
      fleet: () => ({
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
    // The machine's processes: a login shell that finds tmux and claude, and tmux with no session until one starts.
    const ran: Array<{ file: string; args: readonly string[] }> = [];
    const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
      ran.push({ file, args });
      const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
      if (file === "sh") return ok("tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude");
      const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
      return tmux[0] === "has-session" ? Promise.resolve({ code: 1, stdout: "", stderr: "no session" }) : ok();
    };
    const pair = await createBoardAndRunner({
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
      runner: {
        detachedSessions: { platform: "linux", run },
        ...(runnerGit
          ? {
              sailGit: async (args: string[], cwd: string) => {
                runnerGit(args, cwd);
                return { code: 0, stdout: "", stderr: "" };
              },
            }
          : {}),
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
    // The owner's task, approved as they make it; started with nothing on any machine yet.
    const task = asOwner(() => {
      const made = board.services.tasks.create({
        projectId: project.id,
        title: "Build it",
        plan: PLAN,
      });
      board.services.tasks.move(made.id, { status: "in_progress" }, "user");
      return made;
    });
    const owner = (await signInBrowser(board)).request;
    const startedThere = () => ran.filter((r) => r.args.includes("new-session"));
    return { ...pair, task, spawned, startedThere, owner };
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
    const { board, machine, task, spawned, startedThere, owner } = await setup();
    const check = await owner(`/api/tasks/${task.id}/move?to=${machine.id}`);
    expect(((await check.json()) as MoveCheck).refusal).toBeNull();
    const options = await owner(`/api/tasks/${task.id}/session-launch-options?on=${machine.id}`);
    expect(await options.json()).toMatchObject({ machine: { name: "engine" } });

    // In engine's checkout: the test's runner has no git repository to make a worktree in.
    const res = await owner(`/api/tasks/${task.id}/sessions`, {
      method: "POST",
      json: { ...workSession(machine.id), workspace: { mode: "current" } },
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as StartSessionResult).toMatchObject({
      detached: { machine: machine.name },
    });
    expect(board.services.holds.get(task.id)).toMatchObject({
      machineId: machine.id,
    });
    // Detached there in tmux: no terminal opens here.
    expect(startedThere()).toHaveLength(1);
    expect(spawned).toEqual([]);
  });

  it("refuses to move the task away from engine, which a reassign does", async () => {
    const { board, machine, task, net, owner, addRunner } = await setup();
    const devbox = await addRunner("devbox");
    // devbox has the project's folder, so only the move itself stands in the way.
    const folder = mkdtempSync(join(tmpdir(), "devbox-app-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    await devbox.app.services.workingCopies.setCheckout(
      await board.integrations.remoteWork.carried(task.id, devbox.machine.id).then((c) => c.project),
      folder,
    );
    await board.integrations.fleet.check(devbox.machine.id);
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const check = (await (await owner(`/api/tasks/${task.id}/move?to=${devbox.machine.id}`)).json()) as MoveCheck;
    expect(check).toMatchObject({
      from: { machineId: machine.id, name: "engine" },
      to: { machineId: devbox.machine.id, name: "devbox" },
      branch: null,
      refusal: {
        reason: "destination",
        headline: `#${task.number} runs on engine.`,
      },
    });
    const res = await owner(`/api/tasks/${task.id}/sessions`, {
      method: "POST",
      json: workSession(devbox.machine.id),
    });
    expect(res.status).toBe(409);
    // Cortex has nowhere of its own to move it to.
    expect((await owner(`/api/tasks/${task.id}/move?to=here`)).status).toBe(409);
    expect(board.services.holds.get(task.id)).toMatchObject({
      machineId: machine.id,
    });
    expect(net.sent.some((r) => r.path.endsWith("/code"))).toBe(false);
  });

  it("doesn't move the task for a planning session", async () => {
    const { board, machine, task, owner } = await setup();
    const planning = {
      ...workSession(machine.id),
      mode: "plan",
      workspace: { mode: "current" },
    };
    await owner(`/api/tasks/${task.id}/sessions`, {
      method: "POST",
      json: planning,
    });
    expect(board.services.holds.get(task.id)).toBeNull();
  });

  const thread = (moveTo: string, extra: Record<string, unknown> = {}) => ({
    prompt: "Build it",
    modelSelection: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [],
    },
    runtimeMode: "full-access" as const,
    workspace: { mode: "current" as const },
    moveTo,
    ...extra,
  });

  it("doesn't move a task in Review for a follow-up thread, which asks about the work", async () => {
    const { board, machine, task } = await setup();
    board.services.tasks.move(task.id, { status: "review" }, "user");
    // It stays where it is, which is on no machine: Cortex has no T3 Code to ask, and nothing was moved for it.
    await expect(
      asOwner(() => board.integrations.startT3Thread(task.id, thread(machine.id, { followUp: true }), "user")),
    ).rejects.toThrow("Starting a T3 Code thread needs a runner");
    expect(board.services.holds.get(task.id)).toBeNull();
    expect(board.services.tasks.detail(task.id).events.map((e) => e.type)).not.toContain("handed_over");
  });

  it("has the machine fetch origin before it starts a thread from origin's copy of the task's branch", async () => {
    const calls: string[] = [];
    const { board, runner, machine, task, setUpFor } = await setup((args) => calls.push(args.join(" ")));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // The thread's request carries the task (ADR 0042), whose project is set up there.
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    await setUpFor(carried.project);
    const input = thread(machine.id, {
      workspace: {
        mode: "new_worktree",
        baseRef: "origin/aboard/1-abc",
        startFromOrigin: false,
      },
    });
    delete (input as { moveTo?: string }).moveTo;
    // Its T3 Code isn't running in the test, so the thread itself fails, after the fetch.
    await expect(
      runner.integrations.runnerHost.interactive.t3({
        op: "start",
        taskId: task.id,
        input,
        actor: "user",
        carried,
      }),
    ).rejects.toThrow("T3 Code");
    expect(calls).toContain("fetch --quiet origin");
  });

  it("refuses a thread that moves a held task to Cortex, which has no T3 Code, without asking the holder", async () => {
    const { board, machine, task, net } = await setup();
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const asked = net.sent.length;
    const error = await board.integrations.t3LaunchOptions(task.id, undefined, "here").catch((e: unknown) => e);
    expect(String(error)).toContain("Starting a T3 Code thread needs a runner");
    expect(String(error)).not.toContain("engine");
    expect(net.sent.slice(asked)).toEqual([]);
  });
});
