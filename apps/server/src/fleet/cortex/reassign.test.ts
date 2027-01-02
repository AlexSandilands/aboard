import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FLEET_TASKS_PATH, fleetTaskCleanPath, fleetTaskGiveUpPath, type LogbookEntry } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createWorktree } from "../../sail/worktrees.ts";
import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { pickCandidates } from "./picking.ts";
import { HAND_BACK_RETRY_MS } from "./sync.ts";
import { AppError } from "../../errors.ts";
import { SERVER_WAIT } from "../../test/timeouts.ts";

// Reassigning a task from a machine that went away to another one (docs/features/fleet.md#reassigning-a-task), with
// real git: one origin, and each machine's own clone and worktrees. "engine" has the task, "laptop" takes it over.

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }, { title: "Test it" }] }] };

const typed = (events: readonly LogbookEntry[], type: string) =>
  events.filter((e) => e.type === type).map((e) => e.payload);

async function setup() {
  const repo = createGitFixture();
  stops.push(() => repo.cleanup());
  const clone = (name: string) => {
    const dir = join(repo.root, name);
    execFileSync("git", ["clone", "--quiet", repo.origin, dir], { env: testEnv(), stdio: "ignore" });
    return dir;
  };
  /** Every git command a machine ran, to look for a push by force. */
  const ran: string[][] = [];
  const recording: RunGit = (args, cwd) => {
    ran.push(args);
    return defaultRunGit(args, cwd);
  };
  const engineRepo = clone("engine-app");
  const laptopRepo = clone("laptop-app");
  const worktrees = join(repo.root, "engine-worktrees");
  mkdirSync(worktrees);
  const pair = await createBoardAndRunner({
    autoSetUp: false,
    runnerWorktreesDir: worktrees,
    runner: { sailGit: recording, log: { warn: () => {} } },
  });
  stops.push(pair.stop);
  const { board, runner: engine, machine, link, net, clock } = pair;
  const laptop = await pair.addRunner("laptop", {
    worktreesDir: join(repo.root, "laptop-worktrees"),
    integrations: { sailGit: recording, log: { warn: () => {} } },
  });
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({ title: "App", repository: remote });
  const copied = { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` };
  await engine.services.workingCopies.setCheckout(copied, engineRepo);
  await laptop.app.services.workingCopies.setCheckout(copied, laptopRepo);
  await board.integrations.fleet.check(machine.id);
  await board.integrations.fleet.check(laptop.machine.id);

  const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN }));
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));

  // The agent on engine: a worktree of its own, one commit pushed, its session linked on the board (ADR 0042).
  const worktree = await createWorktree(defaultRunGit, {
    repo: engineRepo,
    root: worktrees,
    taskNumber: task.number,
    runId: randomUUID(),
  });
  const commit = (file: string, message: string) => {
    writeFileSync(join(worktree.path, file), `${message}\n`);
    git(worktree.path, "add", file);
    git(worktree.path, "commit", "--quiet", "-m", message);
    return git(worktree.path, "rev-parse", "HEAD");
  };
  const pushedSha = commit("one.txt", "pushed work");
  git(worktree.path, "push", "--quiet", "origin", worktree.branch);
  board.services.links.add(
    task.id,
    {
      agentSession: {
        harness: "claude-code",
        sessionId: randomUUID(),
        cwd: worktree.path,
        machine: { id: engine.instanceId, name: "engine" },
      },
    },
    "claude",
  );
  board.services.tasks.move(task.id, { status: "in_progress" }, "claude");

  const onBoard = () => board.services.tasks.detail(task.id);
  const reassign = () => asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
  /** The board's pass after a read of engine's log, which tells it of the task it lost, and waits for its answer. */
  const tellEngine = async () => {
    // The old machine stops and pushes with real git, which a loaded Windows runner can take more than 5s over. Asked at
    // each look, as the board does at each read: one that joins a try that was cut off is told nothing.
    await vi.waitFor(
      async () => {
        await board.integrations.fleetSync.handBackFinished(machine.id);
        expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
      },
      { timeout: 10_000 },
    );
    // What it pushed is safe: its worktrees of the task are cleaned up after, which is waited for too.
    await vi.waitFor(
      () => expect(net.sent).toContainEqual({ path: fleetTaskCleanPath(task.id), method: "POST" }),
      SERVER_WAIT,
    );
  };
  const originHead = (branch: string) => git(repo.origin, "rev-parse", `refs/heads/${branch}`);
  const originBranches = () => git(repo.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  const gaveUp = () => typed(onBoard().events, "machine_gave_up");
  return {
    board,
    engine,
    machine,
    laptop,
    project,
    task,
    repo,
    worktree,
    commit,
    pushedSha,
    ran,
    link,
    net,
    clock,
    onBoard,
    reassign,
    tellEngine,
    originHead,
    originBranches,
    gaveUp,
  };
}

describe("reassigning a task", { timeout: 30_000 }, () => {
  it("moves it to the new machine at once, while the old one is away, and pushes nothing for it meanwhile", async () => {
    const t = await setup();
    t.commit("two.txt", "never pushed");
    await t.link(false);

    const detail = await t.reassign();
    expect(detail.hold).toMatchObject({ machineId: t.laptop.machine.id, machineName: "laptop" });
    expect(t.onBoard().runOn).toBe(t.laptop.machine.id);
    expect(typed(t.onBoard().events, "reassigned")).toEqual([{ from: "engine", to: "laptop" }]);
    // Told once it is reached: until then nothing of it reaches origin.
    expect(t.board.services.holds.toGiveUp(t.machine.id)).toEqual([t.task.id]);
    expect(t.originHead(t.worktree.branch)).toBe(t.pushedSha);
    expect(t.gaveUp()).toEqual([]);
  });

  it("has the old machine stop and push to its own branch once it is reached, and says what it did", async () => {
    const t = await setup();
    await t.link(false);
    const left = t.commit("two.txt", "leftover work");
    writeFileSync(join(t.worktree.path, "three.txt"), "not committed\n");
    writeFileSync(join(t.worktree.path, ".env"), "TOKEN=secret\n");
    await t.reassign();

    await t.link(true);
    await t.tellEngine();

    expect(t.onBoard().hold?.machineId).toBe(t.laptop.machine.id);
    // Pushed to the branch it was on, and nowhere else.
    const tip = t.originHead(t.worktree.branch);
    expect(git(t.repo.origin, "merge-base", "--is-ancestor", left, tip)).toBe("");
    expect(git(t.repo.origin, "show", "--name-only", "--format=", tip)).toBe("three.txt");
    expect(t.originBranches().toSorted()).toEqual(["feature", "main", t.worktree.branch].toSorted());
    expect(t.gaveUp()).toMatchObject([
      {
        machine: "engine",
        pushed: [
          { branch: t.worktree.branch, count: 2, commits: [{ sha: tip }, { sha: left, subject: "leftover work" }] },
        ],
        kept: [{ path: t.worktree.path, why: "uncommitted", detail: expect.stringContaining(".env") }],
      },
    ]);
    // The worktree itself stays, with what wasn't pushed.
    expect(existsSync(join(t.worktree.path, ".env"))).toBe(true);
    const pushes = t.ran.filter((args) => args[0] === "push");
    expect(pushes.length).toBeGreaterThan(0);
    for (const args of pushes) expect(args.join(" ")).not.toMatch(/force|(^|\s)-f\b|\s\+/);

    // Said once, and the machine can have the task again.
    await t.board.integrations.fleetSync.handBackFinished(t.machine.id);
    expect(t.gaveUp()).toHaveLength(1);
    expect(t.board.services.holds.stillToTell(t.task.id)).toEqual([]);
  });

  it("never writes over a branch that moved on meanwhile", async () => {
    const t = await setup();
    await t.link(false);
    t.commit("two.txt", "leftover work");
    // Someone else pushed to the old branch while the machine was away.
    git(t.repo.checkout, "fetch", "--quiet", "origin");
    git(t.repo.checkout, "checkout", "--quiet", "-b", "theirs", `origin/${t.worktree.branch}`);
    writeFileSync(join(t.repo.checkout, "theirs.txt"), "theirs\n");
    git(t.repo.checkout, "add", "theirs.txt");
    git(t.repo.checkout, "commit", "--quiet", "-m", "theirs");
    git(t.repo.checkout, "push", "--quiet", "origin", `theirs:${t.worktree.branch}`);
    const theirs = t.originHead(t.worktree.branch);
    await t.reassign();

    await t.link(true);
    await t.tellEngine();
    expect(t.originHead(t.worktree.branch)).toBe(theirs);
    expect(t.gaveUp()).toMatchObject([
      { pushed: [], kept: [{ path: t.worktree.path, branch: t.worktree.branch, why: "diverged" }] },
    ]);
  });

  it("has a machine that answers stop what works on the task and push its last work, as part of the move", async () => {
    const t = await setup();
    const last = t.commit("two.txt", "last work");
    const ended = new Promise<void>((resolve) => {
      t.engine.integrations.runnerHost.jobs.start(
        { id: "job-1", kind: "shell", taskId: t.task.id },
        (_request, _update, signal) =>
          new Promise((done) => {
            signal.addEventListener("abort", () => {
              resolve();
              done(null);
            });
          }),
      );
    });

    const detail = await t.reassign();
    await ended;
    expect(detail.hold?.machineName).toBe("laptop");
    expect(t.gaveUp()).toMatchObject([
      { machine: "engine", stopped: ["a command"], pushed: [{ branch: t.worktree.branch, commits: [{ sha: last }] }] },
    ]);
    expect(t.originHead(t.worktree.branch)).toBe(last);
    expect(t.board.services.holds.toGiveUp(t.machine.id)).toEqual([]);
  });

  it("goes on without an old machine that dropped, and has it stop and push once, though its answer was lost", async () => {
    const t = await setup();
    const last = t.commit("two.txt", "never pushed");
    const stopped = vi.fn<() => void>();
    t.engine.integrations.runnerHost.jobs.start(
      { id: "job-1", kind: "shell", taskId: t.task.id },
      (_request, _update, signal) =>
        new Promise((done) => {
          signal.addEventListener("abort", () => done(stopped()));
        }),
    );
    // No check of the link in between: the board still has it as connected.
    t.net.up = false;
    const detail = await t.reassign();
    expect(detail.hold?.machineName).toBe("laptop");
    expect(t.board.services.holds.toGiveUp(t.machine.id)).toEqual([t.task.id]);
    expect(stopped).not.toHaveBeenCalled();

    // It pushes as it is told, but the board doesn't hear: it is still to be told, and is again.
    await t.link(true);
    let lost = false;
    t.net.answering = async (path) => {
      if (path !== fleetTaskGiveUpPath(t.task.id)) return;
      t.net.answering = null;
      t.net.up = false;
      lost = true;
    };
    await t.board.integrations.fleetSync.handBackFinished(t.machine.id);
    await vi.waitFor(() => expect(lost, "engine gave the task up").toBe(true), SERVER_WAIT);
    expect(t.originHead(t.worktree.branch)).toBe(last);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(t.board.services.holds.toGiveUp(t.machine.id)).toEqual([t.task.id]);
    await t.link(true);
    t.clock.now = new Date(t.clock.now.getTime() + HAND_BACK_RETRY_MS);
    await t.tellEngine();
    expect(t.originHead(t.worktree.branch)).toBe(last);
    expect(t.ran.filter((args) => args[0] === "push")).toHaveLength(1);
    expect(t.board.services.holds.toGiveUp(t.machine.id)).toEqual([]);
    // The answer that arrived says what the lost one did.
    expect(t.gaveUp()).toMatchObject([
      {
        machine: "engine",
        stopped: ["a command"],
        pushed: [{ branch: t.worktree.branch, count: 1, commits: [{ sha: last }] }],
      },
    ]);
  });

  it("answers a loss it is asked about again with what both tries pushed to a branch, newest first", async () => {
    const t = await setup();
    const remote = "github.com/acme/app";
    const carried = {
      task: t.board.services.tasks.summary(t.task.id),
      project: { id: t.project.id, title: "App", remote, remoteUrl: `https://${remote}` },
    };
    const giveUp = () => t.engine.integrations.runnerHost.release.giveUp(t.task.id, carried, 2);
    const commits = (count: number, name: string) =>
      Array.from({ length: count }, (_, i) => {
        git(t.worktree.path, "commit", "--quiet", "--allow-empty", "-m", `${name} ${i}`);
        return git(t.worktree.path, "rev-parse", "HEAD");
      }).toReversed();
    const first = commits(2, "first");
    expect((await giveUp()).pushed).toMatchObject([{ count: 2, commits: first.map((sha) => ({ sha })) }]);
    // Until that one is over: asked before, the board would join it.
    await new Promise((done) => setImmediate(done));
    const second = commits(19, "second");
    // 20 are named, the rest counted.
    const named = [...second, first[0]].map((sha) => ({ sha }));
    expect((await giveUp()).pushed).toMatchObject([{ branch: t.worktree.branch, count: 21, commits: named }]);
  });
});

describe("moving a Cortex task to another machine", () => {
  async function cortexPair() {
    const pair = await createBoardAndRunner({ boardRole: "cortex", autoSetUp: false });
    stops.push(pair.stop);
    const { board, runner: engine, machine } = pair;
    const laptop = await pair.addRunner("laptop");
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    const copied = { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` };
    const folders = mkdtempSync(join(tmpdir(), "cortex-move-"));
    stops.push(() => rmSync(folders, { recursive: true, force: true }));
    for (const [name, app] of [
      ["engine", engine],
      ["laptop", laptop.app],
    ] as const) {
      mkdirSync(join(folders, name));
      await app.services.workingCopies.setCheckout(copied, join(folders, name));
    }
    await board.integrations.fleet.check(machine.id);
    await board.integrations.fleet.check(laptop.machine.id);
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const giveUps = () =>
      pair.net.sent.filter((r) => r.path === `${FLEET_TASKS_PATH}/${task.id}/give-up` && r.method === "POST").length;
    return { ...pair, engine, laptop, task, giveUps };
  }

  it("moves it at once, with the old machine told to stop and push, and no copy on either", async () => {
    const { board, engine, laptop, machine, task, giveUps } = await cortexPair();

    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(board.services.tasks.summary(task.id)).toMatchObject({
      hold: { machineId: laptop.machine.id },
      runOn: laptop.machine.id,
    });
    expect(giveUps()).toBe(1);
    const { events } = board.services.tasks.detail(task.id);
    expect(typed(events, "reassigned")).toEqual([{ from: "engine", to: "laptop" }]);
    for (const app of [engine, laptop.app]) expect(() => app.services.tasks.summary(task.id)).toThrow("Task not found");
    // Nothing the engine lost waits to be given up: the task can go back there at once.
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, machine.id, "user"));
    expect(board.services.tasks.summary(task.id).hold?.machineId).toBe(machine.id);
  });

  it("tells an old machine that couldn't be reached to stop and push once it is", async () => {
    const { board, laptop, machine, net, task, giveUps, link } = await cortexPair();
    net.up = false;

    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(board.services.tasks.summary(task.id).hold?.machineId).toBe(laptop.machine.id);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([task.id]);

    // The task went on at once: Sail, merges and the card don't wait for the engine, only a new pick keeps off it.
    expect(board.services.holds.stillToTell(task.id)).toEqual([machine.id]);

    await link(true);
    // Ready as far as the test's machine can be, but for the task it hasn't been told to give up.
    const fleet = { ...board.integrations.fleet, waitFor: () => null, can: () => true, clonesProjects: () => true };
    const engineWait = () =>
      pickCandidates(board.services, fleet, task.id, new Date()).find((c) => c.id === machine.id)?.wait;
    expect(engineWait()).toEqual({ detail: "engine hasn't let go of this task yet" });
    await board.integrations.fleetSync.handBackFinished(machine.id);
    await vi.waitFor(
      () => expect(net.sent).toContainEqual({ path: fleetTaskCleanPath(task.id), method: "POST" }),
      SERVER_WAIT,
    );
    expect(giveUps()).toBe(1);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
    expect(engineWait()).toBeNull();
    // Told once: the next read has nothing to tell it.
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(giveUps()).toBe(1);
  });

  it("asks an old machine that refused to give the task up now and then, and no more once it has it back", async () => {
    const { board, engine, laptop, machine, task, giveUps, clock } = await cortexPair();
    const sync = board.integrations.fleetSync;
    vi.spyOn(engine.integrations.runnerHost.release, "giveUp").mockRejectedValue(new AppError("CONFLICT", "busy"));
    const aWhile = () => (clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS));
    await asOwner(() => sync.reassign(task.id, laptop.machine.id, "user"));
    expect(giveUps()).toBe(1);
    // A pass doesn't wait for what it tells: the machine has answered a later question by then.
    const pass = async () => {
      await sync.handBackFinished(machine.id);
      for (let i = 0; i < 3; i++) await board.integrations.fleet.refresh(machine.id);
    };
    await pass();
    expect(giveUps()).toBe(1);
    aWhile();
    await pass();
    expect(giveUps()).toBe(2);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([task.id]);

    await asOwner(() => sync.reassign(task.id, machine.id, "user"));
    aWhile();
    await pass();
    expect(giveUps()).toBe(2);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
    expect(board.services.tasks.summary(task.id).hold?.machineId).toBe(machine.id);
  });
});

describe("taking a Cortex task back from its machine", () => {
  it.each([
    [false, true],
    [true, true],
    [false, false],
  ])("has the machine stop and push (forced: %s, folder there: %s)", async (force, hasFolder) => {
    const pair = await createBoardAndRunner({ boardRole: "cortex", autoSetUp: false });
    stops.push(pair.stop);
    const { board, runner, machine, net } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    const folder = mkdtempSync(join(tmpdir(), "cortex-take-back-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    await runner.services.workingCopies.setCheckout(
      { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` },
      folder,
    );
    await board.integrations.fleet.check(machine.id);
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const giveUps = () =>
      net.sent.filter((r) => r.path === `${FLEET_TASKS_PATH}/${task.id}/give-up` && r.method === "POST");

    if (!hasFolder) {
      // Unchosen since, or a replaced install: nothing there to push, and the give-up still answers.
      vi.spyOn(runner.services.workingCopies, "carried").mockImplementation(() => {
        throw new AppError("CONFLICT", "App isn't set up on engine");
      });
    }
    await asOwner(() => board.integrations.fleetSync.release(task.id, { force }, "user"));
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    await vi.waitFor(() => expect(giveUps()).toHaveLength(1), SERVER_WAIT);
    await vi.waitFor(() => expect(board.services.holds.toGiveUp(machine.id)).toEqual([]), SERVER_WAIT);
    // What it pushed is safe: its worktrees for the task are cleaned up after.
    await vi.waitFor(
      () => expect(net.sent).toContainEqual({ path: fleetTaskCleanPath(task.id), method: "POST" }),
      SERVER_WAIT,
    );
  });
});
