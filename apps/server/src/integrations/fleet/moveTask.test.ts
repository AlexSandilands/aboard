import type { MoveCheck, StartSessionResult } from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import type { LaunchSpec } from "../terminal.ts";
import type { ProcessAnswer } from "./detachedSessions.ts";
import { createLaunchHandOver } from "./launchOn.ts";

// Moving a started task for a session that writes code (#234, ADR 0020): the board checks what of the task's code
// here isn't pushed, then hands it to the new machine before the session starts. A machine keeps no copy of a task to
// say what of it is pushed (ADR 0042), so a task is never moved away from one.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const ROUTES = [{ kind: "socket" as const, deviceId: "device-engine" }];
const BRANCH = "aboard/1-abc";

/**
 * A started task, on the board or held by "engine", with fake machines and a recording sync. `codeHere` is what the
 * board's checkout has on the task's branch that origin doesn't.
 */
function unit(opts: {
  heldBy?: "engine";
  connected?: boolean;
  busyLink?: "here" | "engine";
  codeHere?: { commits?: number; files?: number };
}) {
  const h = createTestHarness();
  const s = h.services;
  const root = mkdtempSync(join(tmpdir(), "move-task-"));
  stops.push(() => rmSync(root, { recursive: true, force: true }));
  const project = s.projects.create({ title: "App", workspaceRoot: root });
  const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
  const devbox = s.fleet.add({ instanceId: randomUUID(), name: "devbox", routes: ROUTES });
  const task = s.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN });
  s.tasks.move(task.id, { status: "in_progress" }, "user");
  let held: string | null = null;
  if (opts.heldBy) {
    s.holds.place(task.id, engine.id, "user");
    held = engine.id;
  }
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
  const links = [
    ...(opts.busyLink
      ? [
          link(
            "agent_session",
            {
              harness: "claude-code",
              sessionId: randomUUID(),
              cwd: "/w/1",
              ...(opts.busyLink === "engine"
                ? { machine: { id: s.fleet.get(engine.id).instanceId, name: "engine" } }
                : {}),
            },
            { status: "busy" },
          ),
        ]
      : []),
    // The task's PR, whose branch the board's checkout has checked out.
    ...(opts.codeHere ? [link("pr", { number: 9 }, { headRef: BRANCH, state: "open", isCrossRepository: false })] : []),
  ];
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
  /** The board's checkout, on the task's branch, which origin has. */
  const gitHere = async (args: string[]) => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const line = args.join(" ");
    if (line === "rev-parse --abbrev-ref HEAD") return ok(`${BRANCH}\n`);
    if (line === `rev-parse --verify --quiet refs/remotes/origin/${BRANCH}`) return ok();
    if (line === `rev-parse --verify --quiet refs/heads/${BRANCH}^{commit}`) return ok();
    if (args[0] === "rev-list") return ok(`${opts.codeHere?.commits ?? 0}\n`);
    if (args[0] === "status") return ok(" M a.ts\n".repeat(opts.codeHere?.files ?? 0));
    if (args[0] === "worktree") return ok(`worktree ${root}\nbranch refs/heads/${BRANCH}\n`);
    return { code: 1, stdout: "", stderr: "" };
  };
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
    // Without `codeHere` the board's checkout isn't a repository: nothing here can be unpushed.
    runGit: async (args) => (opts.codeHere ? gitHere(args) : { code: 128, stdout: "", stderr: "not a git repository" }),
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
    expect(check).toMatchObject({ from: { machineId: null, name: "this machine" }, to: { name: "devbox" } });
    expect(check.refusal).toBeNull();
    expect(launchOn.target(task.id, devbox.id)).toMatchObject({ name: "devbox" });
    await expect(
      launchOn.around(task.id, "session", "user", async () => void calls.push("launch"), undefined, devbox.id),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["handOver devbox", "launch"]);
  });

  it("refuses to move a held task away from its machine, here or to another, which has no copy to check", async () => {
    const { launchOn, task, devbox, launch, calls, requested } = unit({ heldBy: "engine" });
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

  it("refuses while this machine has commits on the task's branch that aren't pushed", async () => {
    const { launchOn, task, devbox, launch, calls } = unit({ codeHere: { commits: 2 } });
    const check: MoveCheck = await launchOn.moveCheck(task.id, devbox.id, "session");
    expect(check.refusal).toEqual({
      reason: "unpushed",
      headline: "2 commits on this machine aren't pushed.",
      detail: `Push ${BRANCH} there first, then start again.`,
    });
    expect(check.branch).toBe(BRANCH);
    await expect(launch()).rejects.toThrow("2 commits on this machine aren't pushed.");
    expect(calls).toEqual([]);
  });

  it("refuses while it has changes that aren't committed", async () => {
    const { launch, calls } = unit({ codeHere: { files: 3 } });
    await expect(launch()).rejects.toThrow(`This machine has uncommitted changes on ${BRANCH}.`);
    expect(calls).toEqual([]);
  });

  it("refuses while an agent is at work where the code is, and not for one left on another machine", async () => {
    const atWork = unit({ heldBy: "engine", busyLink: "engine" });
    await expect(atWork.launch()).rejects.toThrow(/An agent is still working on #\d+ on engine/);
    const here = unit({ busyLink: "here" });
    await expect(here.launch()).rejects.toThrow(/An agent is still working on #\d+ on this machine/);
    // A busy session the board started before the task went to engine isn't the task's agent there: what refuses the
    // move is that it goes by a reassign.
    const leftBehind = unit({ heldBy: "engine", busyLink: "here" });
    await expect(leftBehind.launch()).rejects.toThrow(/#\d+ runs on engine/);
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

  it("doesn't move a task that hasn't started: Run on decides that", () => {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const engine = s.fleet.add({ instanceId: randomUUID(), name: "engine", routes: ROUTES });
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
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      board: {
        terminalHost: () => ({ platform: "linux", env: {}, readFile: () => null, which: () => "/usr/bin/xterm" }),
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
    const { board } = pair;
    const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = board.services.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN });
    board.services.tasks.move(task.id, { status: "in_progress" }, "user");
    const startedThere = () => ran.filter((r) => r.args.includes("new-session"));
    return { ...pair, task, spawned, startedThere };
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
    const { board, machine, task, spawned, startedThere } = await setup();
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
    // Detached there in tmux: no terminal opens here.
    expect(startedThere()).toHaveLength(1);
    expect(spawned).toEqual([]);
  });

  it("refuses to move the task away from engine, which a reassign does", async () => {
    const { board, machine, task, net } = await setup();
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    const check = (await (await board.request(`/api/tasks/${task.id}/move?to=here`)).json()) as MoveCheck;
    expect(check).toMatchObject({
      from: { machineId: machine.id, name: "engine" },
      to: { machineId: null, name: "this machine" },
      branch: null,
      refusal: { reason: "destination", headline: `#${task.number} runs on engine.` },
    });
    const res = await board.request(`/api/tasks/${task.id}/sessions`, { method: "POST", json: workSession("here") });
    expect(res.status).toBe(409);
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(net.sent.some((r) => r.path.endsWith("/code"))).toBe(false);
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

  it("has the machine fetch origin before it starts a thread from origin's copy of the task's branch", async () => {
    const calls: string[] = [];
    const { board, runner, machine, task, setUpFor } = await setup((args) => calls.push(args.join(" ")));
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    // The thread's request carries the task (ADR 0042), whose project is set up there.
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    await setUpFor(carried.project);
    const input = thread(machine.id, {
      workspace: { mode: "new_worktree", baseRef: "origin/aboard/1-abc", startFromOrigin: false },
    });
    delete (input as { moveTo?: string }).moveTo;
    // Its T3 Code isn't running in the test, so the thread itself fails, after the fetch.
    await expect(
      runner.integrations.runnerHost.interactive.t3({ op: "start", taskId: task.id, input, actor: "user", carried }),
    ).rejects.toThrow("T3 Code");
    expect(calls).toContain("fetch --quiet origin");
  });

  it("reads this machine's own T3 Code for a thread that moves a held task here, not the holder's", async () => {
    const { board, machine, task } = await setup();
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    // Neither T3 Code runs in the test, so each says so in its own words: the holder's answer comes "On engine".
    const error = await board.integrations.t3LaunchOptions(task.id, undefined, "here").catch((e: unknown) => e);
    expect(String(error)).toContain("T3 Code is not running");
    expect(String(error)).not.toContain("engine");
  });
});
