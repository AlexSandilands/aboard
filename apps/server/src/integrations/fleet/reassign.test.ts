import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { FLEET_TASKS_PATH, fleetTaskCleanPath, type LogbookEntry } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import { createFakeGithub, fakePr } from "../../test/fakeGithub.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createWorktree } from "../../sail/worktrees.ts";
import { defaultRunGit, type RunGit } from "../backup.ts";
import type { IntegrationOverrides } from "../index.ts";
import type { FetchFn } from "../t3.ts";
import { pickCandidates } from "./picking.ts";
import { HAND_BACK_RETRY_MS } from "./sync.ts";
import { AppError } from "../../errors.ts";

// Reassigning a task from a machine that went away to another one (docs/features/fleet.md#reassigning-a-task), with
// real git: one origin, and each machine's own clone and worktrees. "engine" has the task, "laptop" takes it over.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0).toReversed()) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }, { title: "Test it" }] }] };

const typed = (events: readonly LogbookEntry[], type: string) =>
  events.filter((e) => e.type === type).map((e) => e.payload);

const openSnapshot = (headRef: string, state = "open", headOid?: string) =>
  ({
    ...(headOid ? { headOid } : {}),
    state,
    title: "Ship it",
    checks: "passing",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef,
    updatedAt: null,
  }) as never;

async function setup(laptopOverrides: IntegrationOverrides = {}) {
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
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    autoSetUp: false,
    runnerWorktreesDir: worktrees,
    runner: { sailGit: recording, log: { warn: () => {} } },
  });
  stops.push(pair.stop);
  const { board, runner: engine, machine, sync, link, net } = pair;
  const laptop = await pair.addRunner("laptop", {
    worktreesDir: join(repo.root, "laptop-worktrees"),
    integrations: { sailGit: recording, log: { warn: () => {} }, ...laptopOverrides },
  });
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const copied = {
    id: project.id,
    title: "App",
    remote: "github.com/acme/app",
    remoteUrl: "git@github.com:acme/app.git",
  };
  engine.services.workingCopies.setCheckout(copied, engineRepo);
  laptop.app.services.workingCopies.setCheckout(copied, laptopRepo);

  const task = board.services.tasks.create({ projectId: project.id, title: "Ship it", plan: PLAN });
  await board.integrations.fleetSync.handOver(task.id, machine.id, "user");

  // The agent on engine: a worktree of its own, one commit pushed.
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
  engine.services.links.add(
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
  engine.services.tasks.move(task.id, { status: "in_progress" }, "claude");
  await sync();
  await board.integrations.fleetSync.readBranches(machine.id);

  const onBoard = () => board.services.tasks.detail(task.id);
  const readLaptop = () => board.integrations.fleetSync.pump(laptop.machine.id);
  const reassign = async () => {
    const detail = await board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user");
    await readLaptop();
    return detail;
  };
  /** Reads engine's log until it has given the task up and said so. */
  const engineLetsGo = async () => {
    await sync();
    await vi.waitFor(() => expect(engine.services.workingCopies.role(task.id)).not.toBe("held"), { timeout: 20_000 });
    await sync();
  };
  const originHead = (branch: string) => git(repo.origin, "rev-parse", `refs/heads/${branch}`);
  const originBranches = () => git(repo.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  return {
    board,
    engine,
    machine,
    laptop,
    project,
    task,
    repo,
    engineRepo,
    worktree,
    commit,
    pushedSha,
    ran,
    sync,
    link,
    net,
    onBoard,
    reassign,
    engineLetsGo,
    originHead,
    originBranches,
    readLaptop,
  };
}

describe("reassigning a task", () => {
  it("moves it to the new machine on a fresh branch from what was pushed", async () => {
    const t = await setup();
    const unpushed = t.commit("two.txt", "never pushed");
    await t.link(false);

    const detail = await t.reassign();
    expect(detail.hold).toMatchObject({ machineId: t.laptop.machine.id, machineName: "laptop" });
    const fresh = `${t.worktree.branch}-laptop`;
    expect(t.onBoard().workingBranch).toEqual({
      name: fresh,
      from: t.worktree.branch,
      base: t.pushedSha,
      retired: [t.worktree.branch],
    });
    expect(t.originHead(fresh)).toBe(t.pushedSha);
    expect(t.originHead(t.worktree.branch)).toBe(t.pushedSha);
    expect(t.pushedSha).not.toBe(unpushed);
    expect(t.onBoard().runOn).toBe(t.laptop.machine.id);

    const { events } = t.onBoard();
    expect(typed(events, "reassigned")).toEqual([{ from: "engine", to: "laptop" }]);
    expect(typed(events, "branch_forked")).toEqual([
      { machine: "engine", branch: fresh, from: t.worktree.branch, base: t.pushedSha },
    ]);
    // What the new machine's agents are given to start from: the fresh branch, never the old one.
    const state = await t.laptop.app.integrations.runnerHost.release.codeState(t.task.id);
    expect(state.branch).toBe(fresh);
  });

  it("refuses what the old machine says afterwards, in the Logbook, and has it stop and push to its own branch", async () => {
    const t = await setup();
    await t.link(false);
    const left = t.commit("two.txt", "leftover work");
    writeFileSync(join(t.worktree.path, "three.txt"), "not committed\n");
    writeFileSync(join(t.worktree.path, ".env"), "TOKEN=secret\n");
    const step = t.engine.services.tasks.detail(t.task.id).phases[0]!.steps[0]!;
    t.engine.services.plans.updateStep(step.id, { status: "done", notes: "Wrote it" }, "claude");
    t.engine.services.tasks.addNote(t.task.id, "Half way there", "claude");
    await t.reassign();
    const before = t.onBoard();

    await t.link(true);
    await t.engineLetsGo();

    const after = t.onBoard();
    expect(after.hold?.machineId).toBe(t.laptop.machine.id);
    expect(after.phases).toEqual(before.phases);
    expect(after.workingBranch).toEqual(before.workingBranch);
    expect(typed(after.events, "late_update_refused").flatMap((p) => (p as { changes: unknown[] }).changes)).toEqual([
      { what: 'marked step 1.1 "Write it" done', text: "Wrote it" },
      { what: "wrote a note", text: "Half way there" },
    ]);

    // Pushed to the branch it was on, and nowhere else.
    const tip = t.originHead(t.worktree.branch);
    expect(git(t.repo.origin, "merge-base", "--is-ancestor", left, tip)).toBe("");
    expect(git(t.repo.origin, "show", "--name-only", "--format=", tip)).toBe("three.txt");
    expect(t.originHead(`${t.worktree.branch}-laptop`)).toBe(t.pushedSha);
    expect(t.originBranches().toSorted()).toEqual(
      ["feature", "main", t.worktree.branch, `${t.worktree.branch}-laptop`].toSorted(),
    );
    const [gaveUp] = typed(after.events, "machine_gave_up");
    expect(gaveUp).toMatchObject({
      machine: "engine",
      pushed: [
        { branch: t.worktree.branch, count: 2, commits: [{ sha: tip }, { sha: left, subject: "leftover work" }] },
      ],
      kept: [{ path: t.worktree.path, why: "uncommitted", detail: expect.stringContaining(".env") }],
    });
    // The worktree itself stays, with what wasn't pushed.
    expect(existsSync(join(t.worktree.path, ".env"))).toBe(true);
    const pushes = t.ran.filter((args) => args[0] === "push");
    expect(pushes.length).toBeGreaterThan(0);
    for (const args of pushes) expect(args.join(" ")).not.toMatch(/force|(^|\s)-f\b|\s\+/);

    // Said once, and the machine can have the task again.
    await t.sync();
    expect(typed(t.onBoard().events, "machine_gave_up")).toHaveLength(1);
    expect(t.board.services.holds.lost(t.task.id, t.machine.id)).toBeNull();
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
    await t.engineLetsGo();
    expect(t.originHead(t.worktree.branch)).toBe(theirs);
    expect(typed(t.onBoard().events, "machine_gave_up")).toMatchObject([
      { pushed: [], kept: [{ path: t.worktree.path, branch: t.worktree.branch, why: "diverged" }] },
    ]);
  });

  it("has a machine that still answers stop and push first, so the new branch has its last work", async () => {
    const t = await setup();
    const last = t.commit("two.txt", "last work");
    t.engine.services.tasks.addNote(t.task.id, "Not read yet", "claude");
    await t.reassign();
    expect(t.onBoard().workingBranch?.base).toBe(last);
    // Its last word was applied, not refused.
    expect(typed(t.onBoard().events, "note")).toEqual([{ text: "Not read yet" }]);
    await t.engineLetsGo();
    expect(typed(t.onBoard().events, "late_update_refused")).toEqual([]);
    expect(typed(t.onBoard().events, "machine_gave_up")).toMatchObject([{ pushed: [{ commits: [{ sha: last }] }] }]);
  });

  it("goes on without the old machine when it drops before the board has noticed", async () => {
    const t = await setup();
    t.commit("two.txt", "never pushed");
    // No check of the link in between: the board still has it as connected.
    t.net.up = false;
    const detail = await t.reassign();
    expect(detail.hold?.machineName).toBe("laptop");
    expect(detail.workingBranch?.base).toBe(t.pushedSha);
  });

  it("stays with an old machine whose answer was lost but that is still there", async () => {
    const t = await setup();
    const last = t.commit("two.txt", "last work");
    t.net.loseAnswers = 1;
    await expect(t.reassign()).rejects.toThrow(/engine couldn't let go of/);
    expect(t.onBoard().hold?.machineName).toBe("engine");
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(false);
    expect((await t.reassign()).workingBranch?.base).toBe(last);
  });

  it("goes on from a branch the old machine pushes only as it lets go", async () => {
    const t = await setup();
    // Never pushed, and never seen by the board: the usual state in the middle of the work.
    git(t.repo.origin, "update-ref", "-d", `refs/heads/${t.worktree.branch}`);
    git(t.engineRepo, "fetch", "--quiet", "--prune", "origin");
    t.board.db.prepare("UPDATE task_holds SET branch = NULL").run();
    const last = t.commit("two.txt", "last work");
    const detail = await t.reassign();
    expect(detail.workingBranch).toEqual({
      name: `${t.worktree.branch}-laptop`,
      from: t.worktree.branch,
      base: last,
      retired: [t.worktree.branch],
    });
  });

  describe("with a second, newer session on a branch of its own", () => {
    const second = async (t: Awaited<ReturnType<typeof setup>>) => {
      const worktree = await createWorktree(defaultRunGit, {
        repo: t.engineRepo,
        root: join(t.repo.root, "engine-worktrees"),
        taskNumber: t.task.number,
        runId: randomUUID(),
      });
      writeFileSync(join(worktree.path, "newer.txt"), "newer\n");
      git(worktree.path, "add", "newer.txt");
      git(worktree.path, "commit", "--quiet", "-m", "newer work");
      git(worktree.path, "push", "--quiet", "origin", worktree.branch);
      // Links made in the same millisecond have no order.
      await new Promise((resolve) => setTimeout(resolve, 5));
      t.engine.services.links.add(
        t.task.id,
        {
          agentSession: {
            harness: "claude-code",
            sessionId: randomUUID(),
            cwd: worktree.path,
            machine: { id: t.engine.instanceId, name: "engine" },
          },
        },
        "claude",
      );
      await t.sync();
      return worktree;
    };

    it.each([true, false])("goes on from the newer one (the machine answers: %s)", async (answers) => {
      const t = await setup();
      const newer = await second(t);
      // Left lying in the older one: pushed there, and no reason to go on from it.
      if (answers) writeFileSync(join(t.worktree.path, "stray.log"), "x\n");
      else {
        t.board.services.holds.seenOnBranch(t.task.id, t.machine.id, newer.branch);
        await t.link(false);
      }
      expect((await t.reassign()).workingBranch).toMatchObject({
        name: `${newer.branch}-laptop`,
        from: newer.branch,
        base: t.originHead(newer.branch),
      });
    });

    it("goes on from the open pull request's branch, whichever session is newer", async () => {
      const t = await setup();
      const newer = await second(t);
      writeFileSync(join(newer.path, "stray.log"), "x\n");
      const url = "https://github.com/acme/app/pull/7";
      t.engine.services.links.add(t.task.id, { value: url }, "claude");
      const link = t.engine.services.tasks.detail(t.task.id).links.find((l) => l.url === url)!;
      t.engine.services.links.setSnapshot(link.id, openSnapshot(t.worktree.branch));
      await t.sync();
      expect((await t.reassign()).workingBranch?.from).toBe(t.worktree.branch);
      expect(typed(t.onBoard().events, "branch_forked")).toMatchObject([{ pullRequests: [url] }]);
    });
  });

  describe("with a session the board started from the task's branch", () => {
    /** As the hand-off dialog does: its worktree is on a branch of its own, with one commit nobody pushed. */
    const startSession = async (t: Awaited<ReturnType<typeof setup>>, app: typeof t.engine, branch: string) => {
      const { cwd } = await app.integrations.runnerHost.interactive.session({
        taskId: t.task.id,
        harness: "claude-code",
        sessionId: randomUUID(),
        label: "Implement",
        actor: "user",
        workspace: { mode: "new_worktree", baseRef: `origin/${branch}` },
      });
      writeFileSync(join(cwd, "session.txt"), "session\n");
      git(cwd, "add", "session.txt");
      git(cwd, "commit", "--quiet", "-m", "not pushed yet");
      return git(cwd, "rev-parse", "HEAD");
    };

    it("has its last commits in the new branch, when it went on from an open pull request's", async () => {
      const t = await setup();
      const url = "https://github.com/acme/app/pull/7";
      t.engine.services.links.add(t.task.id, { value: url }, "claude");
      const link = t.engine.services.tasks.detail(t.task.id).links.find((l) => l.url === url)!;
      t.engine.services.links.setSnapshot(link.id, openSnapshot(t.worktree.branch));
      const last = await startSession(t, t.engine, t.worktree.branch);
      await t.sync();
      expect((await t.reassign()).workingBranch).toMatchObject({ from: t.worktree.branch, base: last });
      expect(typed(t.onBoard().events, "branch_forked")).toMatchObject([{ pullRequests: [url] }]);
    });

    it("has them when the task is reassigned a second time", async () => {
      const t = await setup();
      await t.reassign();
      await t.engineLetsGo();
      const fresh = t.onBoard().workingBranch!.name!;
      const last = await startSession(t, t.laptop.app, fresh);
      await t.readLaptop();
      const detail = await t.board.integrations.fleetSync.reassign(t.task.id, t.machine.id, "user");
      expect(detail.workingBranch).toMatchObject({ from: fresh, base: last });
    });
  });

  it.each([
    ["is there", true],
    ["is away", false],
  ])(
    "goes on from the follow-up's branch once the fresh one's pull request has merged, when its machine %s",
    async (_, there) => {
      const t = await setup();
      await t.reassign();
      await t.engineLetsGo();
      const fresh = t.onBoard().workingBranch!.name!;
      // The board last looked while the fresh branch was still what the work was on.
      await t.board.integrations.fleetSync.readBranches(t.laptop.machine.id);
      expect(t.board.services.holds.get(t.task.id)?.branch).toBe(fresh);
      const { links, tasks } = t.laptop.app.services;
      const url = "https://github.com/acme/app/pull/8";
      links.add(t.task.id, { value: url }, "claude");
      const merged = tasks.detail(t.task.id).links.find((l) => l.url === url)!;
      links.setSnapshot(merged.id, openSnapshot(fresh, "merged"));
      const machine = { id: t.laptop.app.instanceId, name: "laptop" };
      links.add(t.task.id, { t3Thread: { environmentId: "env-1", threadId: "next", machine } }, "user");
      const thread = tasks.detail(t.task.id).links.find((l) => l.kind === "t3_thread")!;
      links.setSnapshot(thread.id, { branch: "follow-up", archived: false, status: "idle" } as never);
      git(t.repo.origin, "branch", "follow-up", "main");
      await t.readLaptop();
      t.laptop.net.up = there;
      await t.board.integrations.fleet.check(t.laptop.machine.id);
      const detail = await t.board.integrations.fleetSync.reassign(t.task.id, t.machine.id, "user");
      expect(detail.workingBranch?.from).toBe("follow-up");
    },
  );

  it.each([
    ["starts from the usual base when all that was pushed has merged", false],
    ["goes on from a merged pull request's branch that has had work since", true],
  ])("%s", async (_name, since) => {
    const t = await setup();
    const url = "https://github.com/acme/app/pull/7";
    t.engine.services.links.add(t.task.id, { value: url }, "claude");
    const link = t.engine.services.tasks.detail(t.task.id).links.find((l) => l.url === url)!;
    t.engine.services.links.setSnapshot(link.id, openSnapshot(t.worktree.branch, "merged", t.pushedSha));
    await t.sync();
    const last = since ? t.commit("two.txt", "after the merge") : null;
    if (since) git(t.worktree.path, "push", "--quiet", "origin", t.worktree.branch);
    await t.link(false);
    expect((await t.reassign()).workingBranch).toMatchObject({
      from: since ? t.worktree.branch : null,
      base: last,
      retired: [t.worktree.branch],
    });
  });

  it("isn't undone by what the old machine logs while the new one takes it", async () => {
    const t = await setup();
    const session = t.engine.services.tasks.detail(t.task.id).links.find((l) => l.kind === "agent_session")!;
    const reading: Promise<unknown>[] = [];
    t.laptop.net.answering = async (path) => {
      if (path !== FLEET_TASKS_PATH || reading.length > 0) return;
      // The session's end is read there some seconds after it was stopped.
      t.engine.services.links.setSnapshot(session.id, { status: "not_running" } as never);
      t.engine.services.tasks.addNote(t.task.id, "One last word", "claude");
      reading.push(t.sync());
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const detail = await t.reassign();
    await Promise.all(reading);
    expect(detail.hold?.machineName).toBe("laptop");
    expect(typed(t.onBoard().events, "late_update_refused")).toEqual([
      { machine: "engine", changes: [{ what: "wrote a note", text: "One last word" }] },
    ]);
  });

  it("lets work go on on the old machine after a reassign that failed, also when it couldn't be told", async () => {
    const t = await setup();
    t.laptop.net.answering = async (path) => {
      if (path !== FLEET_TASKS_PATH) return;
      t.laptop.net.up = false;
      await t.link(false);
      throw new Error("gone");
    };
    await expect(t.reassign()).rejects.toThrow(/./);
    expect(t.onBoard().hold?.machineName).toBe("engine");
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(true);
    await t.link(true);
    await t.sync();
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(false);

    // What is done there since is pushed by the next one: the first report doesn't stand in for it.
    const since = t.commit("later.txt", "since then");
    t.laptop.net.answering = null;
    t.laptop.net.up = true;
    await t.board.integrations.fleet.check(t.laptop.machine.id);
    expect((await t.reassign()).workingBranch?.base).toBe(since);
  });

  it("stops again what started between being told to keep a task and to give it up after all", async () => {
    const t = await setup();
    const { release } = t.engine.integrations.runnerHost;
    const first = release.giveUp(t.task.id);
    release.keep(t.task.id);
    const second = release.giveUp(t.task.id);
    expect((await second).id).not.toBe((await first).id);
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(true);
    // Asked again, with nothing in between, it answers the same.
    expect((await release.giveUp(t.task.id)).id).toBe((await second).id);
  });

  it("makes a fork too when the task was taken back without its machine and then handed over", async () => {
    const t = await setup();
    await t.link(false);
    await t.board.integrations.fleetSync.pullBack(t.task.id, { force: true }, "user");
    expect(t.onBoard().workingBranch).toBeNull();
    await t.board.integrations.fleetSync.handOver(t.task.id, t.laptop.machine.id, "user");
    expect(t.onBoard().workingBranch).toMatchObject({ name: `${t.worktree.branch}-laptop`, from: t.worktree.branch });

    // Only once: the task is on its own branch now, whenever the lost machine returns.
    await t.board.integrations.fleetSync.release(t.task.id, {}, "user");
    await t.board.integrations.fleetSync.handOver(t.task.id, t.laptop.machine.id, "user");
    expect(t.onBoard().workingBranch?.name).toBe(`${t.worktree.branch}-laptop`);
  });

  it("starts from what was worked on on the board's own computer since the task was taken back", async () => {
    const t = await setup();
    await t.link(false);
    await t.board.integrations.fleetSync.pullBack(t.task.id, { force: true }, "user");
    git(t.repo.checkout, "fetch", "--quiet", "origin");
    git(t.repo.checkout, "checkout", "--quiet", "-b", "board-work", `origin/${t.worktree.branch}`);
    writeFileSync(join(t.repo.checkout, "here.txt"), "here\n");
    git(t.repo.checkout, "add", "here.txt");
    git(t.repo.checkout, "commit", "--quiet", "-m", "work here");
    git(t.repo.checkout, "push", "--quiet", "origin", "board-work");
    await new Promise((resolve) => setTimeout(resolve, 5));
    t.board.services.links.add(t.task.id, { t3Thread: { environmentId: "env-1", threadId: "here" } }, "user");
    const thread = t.onBoard().links.find((l) => l.kind === "t3_thread")!;
    t.board.services.links.setSnapshot(thread.id, { branch: "board-work", archived: false } as never);
    await t.board.integrations.fleetSync.handOver(t.task.id, t.laptop.machine.id, "user");
    expect(t.onBoard().workingBranch).toEqual({
      name: "board-work-laptop",
      from: "board-work",
      base: t.originHead("board-work"),
      retired: ["board-work", t.worktree.branch],
    });
  });

  it("goes on on the same branch once the machine it was taken back from has let go", async () => {
    const t = await setup();
    await t.link(false);
    await t.board.integrations.fleetSync.pullBack(t.task.id, { force: true }, "user");
    await t.link(true);
    const before = t.originBranches();
    await t.board.integrations.fleetSync.handOver(t.task.id, t.laptop.machine.id, "user");
    expect(t.engine.services.workingCopies.role(t.task.id)).not.toBe("held");
    expect(t.onBoard().workingBranch).toBeNull();
    expect(t.originBranches()).toEqual(before);
  });

  it("doesn't say the user's own edits were the old machine's", async () => {
    const t = await setup();
    await t.link(false);
    const [first, second] = t.onBoard().phases[0]!.steps;
    t.board.services.tasks.update(t.task.id, { title: "Renamed here" }, "user");
    t.board.services.plans.updateStep(first!.id, { status: "done" }, "user");
    t.engine.services.plans.updateStep(second!.id, { status: "done" }, "claude");
    await t.reassign();
    await t.link(true);
    await t.engineLetsGo();
    expect(
      typed(t.onBoard().events, "late_update_refused").flatMap((p) => (p as { changes: unknown[] }).changes),
    ).toEqual([{ what: 'marked step 1.2 "Test it" done' }]);
    expect(t.onBoard().title).toBe("Renamed here");
  });

  it("leaves the task where it was when the new machine can't take it", async () => {
    const t = await setup();
    // Origin refuses the new branch.
    const hook = join(t.repo.origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho nope >&2\nexit 1\n", { mode: 0o755 });
    await expect(t.reassign()).rejects.toThrow(/laptop couldn't push the new branch/);
    expect(t.onBoard().hold?.machineName).toBe("engine");
    expect(t.onBoard().workingBranch).toBeNull();
    expect(t.laptop.app.services.workingCopies.role(t.task.id)).toBeNull();
    // Work may go on there.
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(false);
    expect(t.engine.services.workingCopies.role(t.task.id)).toBe("held");
  });

  it("says what the old machine had stopped and pushed when the new one can't take the task", async () => {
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
    t.laptop.net.answering = async (path) => {
      if (path === FLEET_TASKS_PATH) t.board.services.tasks.update(t.task.id, { title: "Changed" }, "user");
    };
    await expect(t.reassign()).rejects.toThrow(/changed while it was .*stays on engine, .*start it again there/);
    await ended;
    expect(typed(t.onBoard().events, "machine_gave_up")).toMatchObject([
      { machine: "engine", stays: true, stopped: ["a command"], pushed: [{ commits: [{ sha: last }] }] },
    ]);
  });

  it("is refused for a machine that isn't there, the one that has it, and a task nobody holds", async () => {
    const t = await setup();
    const { fleetSync, fleet } = t.board.integrations;
    await expect(fleetSync.reassign(t.task.id, t.machine.id, "user")).rejects.toThrow("engine already has #1");
    t.laptop.net.up = false;
    await fleet.check(t.laptop.machine.id).catch(() => {});
    await expect(fleetSync.reassign(t.task.id, t.laptop.machine.id, "user")).rejects.toThrow("laptop isn't connected");
    expect(t.engine.services.workingCopies.leaving(t.task.id)).toBe(false);
    const own = t.board.services.tasks.create({ projectId: t.project.id, title: "Here", plan: PLAN });
    await expect(fleetSync.reassign(own.id, t.machine.id, "user")).rejects.toThrow("isn't held by a machine");
  });

  it("keeps what the new machine logs before the board has moved the hold", async () => {
    const t = await setup();
    await t.link(false);
    const reading: Promise<unknown>[] = [];
    // The board's open read of laptop's log gets the fork before the hand-over's own answer arrives.
    t.laptop.net.answering = async (path) => {
      if (path !== FLEET_TASKS_PATH || reading.length > 0) return;
      reading.push(t.readLaptop());
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await t.board.integrations.fleetSync.reassign(t.task.id, t.laptop.machine.id, "user");
    await Promise.all(reading);
    expect(typed(t.onBoard().events, "branch_forked")).toHaveLength(1);
    expect(t.onBoard().workingBranch?.name).toBe(`${t.worktree.branch}-laptop`);
  });

  describe("with a pull request open from the old branch", () => {
    const OLD = "https://github.com/acme/app/pull/7";
    const openPr = (t: Awaited<ReturnType<typeof setup>>, url = OLD, headRef = t.worktree.branch) => {
      t.board.services.links.add(t.task.id, { value: url }, "user");
      const link = t.onBoard().links.find((l) => l.url === url)!;
      t.board.services.links.setSnapshot(link.id, openSnapshot(headRef));
    };
    const prLinks = (t: Awaited<ReturnType<typeof setup>>) =>
      t.onBoard().links.flatMap((l) => (l.kind === "pr" ? [l.url] : []));

    it("opens one from the new branch in its place", async () => {
      const gh = createFakeGithub();
      gh.prs.set("acme/app#7", fakePr());
      const fetch: FetchFn = async (url, init) =>
        url.endsWith("/pulls/7")
          ? Response.json({
              number: 7,
              html_url: OLD,
              title: "Ship it",
              body: "Why",
              state: "open",
              draft: false,
              base: { ref: "main", sha: "b" },
              head: { ref: "old", sha: "h" },
            })
          : gh.fetch(url, init);
      const t = await setup({ runGh: gh.runGh, githubFetch: fetch });
      openPr(t);
      await t.link(false);
      await t.reassign();
      await vi.waitFor(async () => {
        await t.readLaptop();
        expect(prLinks(t)).toEqual(["https://github.com/acme/app/pull/101"]);
      });
      expect(gh.mutations).toMatchObject([
        { operation: "CreatePullRequest", input: { headRefName: `${t.worktree.branch}-laptop`, baseRefName: "main" } },
      ]);
      expect(gh.prs.get("acme/app#7")!.state).toBe("OPEN");
      expect(typed(t.onBoard().events, "branch_forked")).toMatchObject([{ pullRequests: [OLD] }]);
    });

    it("leaves the task's other pull requests as they are", async () => {
      const t = await setup();
      openPr(t);
      const others = ["https://github.com/acme/app/pull/8", "https://github.com/acme/other/pull/9"];
      openPr(t, others[0], "feature");
      openPr(t, others[1], "elsewhere");
      await t.link(false);
      await t.reassign();
      await vi.waitFor(async () => {
        await t.readLaptop();
        expect(typed(t.onBoard().events, "note")).toHaveLength(1);
      });
      expect(prLinks(t).toSorted()).toEqual(others);
      expect(t.onBoard().workingBranch).toMatchObject({ from: t.worktree.branch, retired: [t.worktree.branch] });
    });

    it("opens none for a hand-over the board called off", async () => {
      const t = await setup();
      openPr(t);
      await t.link(false);
      // The user changes the task in the seconds the new machine takes it.
      t.laptop.net.answering = async (path) => {
        if (path !== FLEET_TASKS_PATH) return;
        t.board.services.tasks.update(t.task.id, { title: "Changed" }, "user");
        // Long enough for one to be opened too early.
        await new Promise((resolve) => setTimeout(resolve, 100));
      };
      const notes = vi.spyOn(t.laptop.app.services.tasks, "addNote");
      await expect(t.reassign()).rejects.toThrow("changed while it was being handed over");
      await t.readLaptop();
      await t.readLaptop();
      expect(t.laptop.app.services.workingCopies.role(t.task.id)).not.toBe("held");
      expect(notes).not.toHaveBeenCalled();
      expect(prLinks(t)).toEqual([OLD]);
    });

    it("leaves a note for the next agent when none can be opened", async () => {
      const t = await setup();
      openPr(t);
      await t.link(false);
      await t.reassign();
      await vi.waitFor(async () => {
        await t.readLaptop();
        expect(typed(t.onBoard().events, "note")).toEqual([
          { text: expect.stringMatching(/No pull request could be opened from .*-laptop in the place of .*\/pull\/7/) },
        ]);
      });
      expect(prLinks(t)).toEqual([]);
    });
  });

  it("starts from the usual base when nothing was pushed, and says so", async () => {
    const t = await setup();
    git(t.repo.origin, "update-ref", "-d", `refs/heads/${t.worktree.branch}`);
    await t.link(false);
    await t.reassign();
    expect(t.onBoard().workingBranch).toEqual({ name: null, from: null, base: null, retired: [t.worktree.branch] });
    expect(typed(t.onBoard().events, "branch_forked")).toEqual([
      { machine: "engine", branch: null, from: null, base: null },
    ]);
  });

  it("gives the branch a new name each time, and takes the task back to a machine that had it", async () => {
    const t = await setup();
    await t.reassign();
    await t.engineLetsGo();
    const first = t.onBoard().workingBranch!.name!;
    await t.board.integrations.fleetSync.reassign(t.task.id, t.machine.id, "user");
    await t.sync();
    expect(t.onBoard().hold?.machineName).toBe("engine");
    expect(t.onBoard().workingBranch).toMatchObject({
      name: `${first}-engine`,
      from: first,
      retired: [t.worktree.branch, first],
    });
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
      app.services.workingCopies.setCheckout(copied, join(folders, name));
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
    const { board, laptop, machine, net, task, giveUps } = await cortexPair();
    net.up = false;

    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(board.services.tasks.summary(task.id).hold?.machineId).toBe(laptop.machine.id);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([task.id]);

    // The task went on at once: Sail, merges and the card don't wait for the engine, only a new pick keeps off it.
    expect(board.services.holds.lettingGo(task.id)).toEqual([]);
    expect(board.services.tasks.summary(task.id).lettingGo).toBeUndefined();
    expect(board.services.holds.stillToTell(task.id)).toEqual([machine.id]);

    net.up = true;
    await board.integrations.fleet.check(machine.id);
    // Ready as far as the test's machine can be, but for the task it hasn't been told to give up.
    const fleet = { ...board.integrations.fleet, waitFor: () => null, can: () => true, clonesProjects: () => true };
    const engineWait = () =>
      pickCandidates(board.services, fleet, task.id, new Date()).find((c) => c.id === machine.id)?.wait;
    expect(engineWait()).toEqual({ detail: "engine hasn't let go of this task yet" });
    await board.integrations.fleetSync.handBackFinished(machine.id);
    await vi.waitFor(() => expect(net.sent).toContainEqual({ path: fleetTaskCleanPath(task.id), method: "POST" }));
    expect(giveUps()).toBe(1);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
    expect(engineWait()).toBeNull();
    // Told once: the next read has nothing to tell it.
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(giveUps()).toBe(1);
  });

  it("asks an old machine that refused to give the task up again only after a while", async () => {
    const { board, engine, laptop, machine, task, giveUps, clock } = await cortexPair();
    const refuse = vi
      .spyOn(engine.integrations.runnerHost.release, "giveUp")
      .mockRejectedValue(new AppError("CONFLICT", "busy"));
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(giveUps()).toBe(1);

    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(giveUps()).toBe(1);

    refuse.mockRestore();
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await board.integrations.fleetSync.handBackFinished(machine.id);
    await vi.waitFor(() => expect(board.services.holds.toGiveUp(machine.id)).toEqual([]));
    expect(giveUps()).toBe(2);
  });

  it("goes back to an old machine that hasn't been told yet without telling it", async () => {
    const { board, laptop, machine, net, task, giveUps } = await cortexPair();
    net.up = false;
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    net.up = true;
    await board.integrations.fleet.check(machine.id);

    await asOwner(() => board.integrations.fleetSync.reassign(task.id, machine.id, "user"));
    expect(board.services.tasks.summary(task.id).hold?.machineId).toBe(machine.id);
    expect(board.services.holds.toGiveUp(machine.id)).toEqual([]);
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(giveUps()).toBe(0);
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
    runner.services.workingCopies.setCheckout(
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
    await vi.waitFor(() => expect(giveUps()).toHaveLength(1));
    await vi.waitFor(() => expect(board.services.holds.toGiveUp(machine.id)).toEqual([]));
    // What it pushed is safe: its worktrees for the task are cleaned up after.
    await vi.waitFor(() => expect(net.sent).toContainEqual({ path: fleetTaskCleanPath(task.id), method: "POST" }));
  });
});
