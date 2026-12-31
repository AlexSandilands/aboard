import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { AppError } from "../errors.ts";
import { SESSION_BRANCH_PREFIX } from "./runner/runnerInteractive.ts";
import { HAND_BACK_RETRY_MS } from "./cortex/sync.ts";
import { PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";

// A finished task coming back from its machine by itself (docs/features/fleet.md#handing-a-finished-task-back).

const stops: Array<() => void> = [];
const dirs: string[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner(options);
  stops.push(pair.stop);
  const { board, machine } = pair;
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({ title: "App", repository: remote });
  // The user chooses the project's folder on the machine first (ADR 0019).
  await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
  await board.integrations.fleet.check(machine.id);
  const task = asOwner(() =>
    board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    }),
  );
  await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  const handBack = () => board.integrations.fleetSync.handBackFinished(machine.id);
  // The machine keeps no copy (ADR 0042): a hand-back is the board telling it to clean up after the task.
  const cleans = () => pair.net.sent.filter((r) => r.path === `/fleet/tasks/${task.id}/clean`);
  return { ...pair, project, task, handBack, cleans };
}

/** Finishes the task, as its agent on the machine would: its calls change the board's task. */
function finish(pair: Awaited<ReturnType<typeof setup>>, how: "done" | "wont_do" = "done") {
  const { board, task } = pair;
  if (how === "done") board.services.tasks.move(task.id, { status: "done" }, "claude");
  else board.services.tasks.close(task.id, { resolution: "wont_do" }, "claude");
}

const SESSION = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";

describe("handing a finished task back", () => {
  it("takes a Done task back by itself, says so in one line, and keeps where it ran", async () => {
    const pair = await setup();
    const { board, task, handBack, machine, cleans } = pair;
    finish(pair);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    await handBack();

    const back = board.services.tasks.detail(task.id);
    expect(back.hold).toBeNull();
    expect(back.status).toBe("done");
    expect(back.ranOn).toEqual({ machineId: machine.id, machineName: "engine", prefix: machine.prefix });
    const released = back.events.filter((e) => e.type === "released");
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ actor: "board", payload: { handedBack: "done", kept: [] } });
    // Nothing else: no run-on change (a reopened task follows its own or its project's choice), no attention.
    expect(back.events.some((e) => e.type === "run_on")).toBe(false);
    expect(back.attentionRequest).toBeNull();
    expect(cleans()).toHaveLength(1);
  });

  it("is started by the board's own read of the machine's log", async () => {
    // The hand-back follows a read the machine holds open while it has nothing new: held 0.2s, not 8s.
    const pair = await setup({ board: { fleet: { pollWaitMs: 200 } } });
    const { board, task } = pair;
    finish(pair);
    board.integrations.fleetSync.start();
    await vi.waitFor(() => expect(board.services.tasks.summary(task.id).hold).toBeNull(), { timeout: 10_000 });
    expect(board.services.tasks.detail(task.id).events.some((e) => e.type === "released")).toBe(true);
  });

  it("leaves a task that isn't finished where it is", async () => {
    const { board, task, handBack, cleans } = await setup();
    board.services.tasks.move(task.id, { status: "review" }, "claude");
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(cleans()).toEqual([]);
  });

  it("is refused by the machine while something there still works on the task, and asked again later", async () => {
    const pair = await setup();
    const { board, runner, task, handBack, cleans, clock } = pair;
    finish(pair);
    // A job the board can't see: only the machine knows it is going.
    let done = () => {};
    runner.integrations.runnerHost.jobs.start({ id: "job-1", kind: "shell", taskId: task.id }, () => {
      return new Promise((resolve) => {
        done = () => resolve(null);
      });
    });
    await Promise.resolve();

    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(cleans()).toHaveLength(1);
    // Not asked again straight away.
    await handBack();
    expect(cleans()).toHaveLength(1);

    done();
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(cleans()).toHaveLength(2);
  });

  it("takes a task finished while the machine was away back once it is reached again", async () => {
    const pair = await setup();
    const { board, task, link, handBack, cleans } = pair;
    finish(pair);
    await link(false);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(cleans()).toEqual([]);

    await link(true);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("runs one pass per machine at a time", async () => {
    const pair = await setup();
    finish(pair);
    await Promise.all([pair.handBack(), pair.handBack()]);
    expect(pair.board.services.tasks.summary(pair.task.id).hold).toBeNull();
    expect(pair.cleans()).toHaveLength(1);
  });
});

/** A repository with an `origin`, and worktrees of it under `worktrees`, made with the real git. */
function repoWithWorktrees() {
  const root = mkdtempSync(join(tmpdir(), "hand-back-"));
  dirs.push(root);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" })
      .toString()
      .trim();
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const worktrees = join(root, "worktrees");
  mkdirSync(origin);
  git(origin, "init", "--bare", "-b", "main");
  git(root, "clone", origin, repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "first");
  git(repo, "push", "origin", "HEAD:main");
  const worktree = (name: string, branch: string) => {
    const path = join(worktrees, "repo", name);
    git(repo, "worktree", "add", "-b", branch, path, "origin/main");
    return path;
  };
  return { root, repo, worktrees, git, worktree };
}

describe("cleaning up a finished task's worktrees on the machine", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  /**
   * Links a session on the machine to the task, as its agent's `link` does, with what the machine answers of it when
   * the board asks (null: nothing yet).
   */
  const sessionsThere = (
    pair: Awaited<ReturnType<typeof setup>>,
    sessions: Array<[cwd: string, status: string | null, machine?: { id: string; name: string }]>,
  ) => {
    const engine = { id: pair.runner.instanceId, name: "engine" };
    const ids = sessions.map(([cwd, , machine], i) => {
      const sessionId = SESSION.replace(/.$/, String(i));
      pair.board.services.links.add(
        pair.task.id,
        { agentSession: { harness: "claude-code", sessionId, cwd, machine: machine ?? engine } },
        "claude",
      );
      return sessionId;
    });
    vi.spyOn(pair.runner.integrations, "linkStatus").mockResolvedValue({
      sessions: sessions.flatMap(([, status], i) =>
        status ? [{ sessionId: ids[i]!, snapshot: { status, inApp: false } as never }] : [],
      ),
      threads: [],
    });
  };

  it("removes those with nothing to lose, keeps those with work, and never touches the checkout", async () => {
    const repo = repoWithWorktrees();
    const pair = await setup({ runnerWorktreesDir: repo.worktrees });
    const { board, task } = pair;
    const empty = repo.worktree("1-aaaaaaaa", "sail/1-aaaaaaaa");
    const unpushed = repo.worktree("1-bbbbbbbb", `${SESSION_BRANCH_PREFIX}1-bbbbbbbb`);
    writeFileSync(join(unpushed, "work.txt"), "work\n");
    repo.git(unpushed, "add", ".");
    repo.git(unpushed, "commit", "-m", "not pushed");
    const dirty = repo.worktree("1-cccccccc", "sail/1-cccccccc");
    writeFileSync(join(dirty, "scratch.txt"), "uncommitted\n");
    // A session still open at its prompt: its folder stays, though it has nothing to lose.
    const open = repo.worktree("1-dddddddd", "sail/1-dddddddd");
    // Linked a moment ago, its status not read yet: its new worktree stays too.
    const fresh = repo.worktree("1-eeeeeeee", "sail/1-eeeeeeee");
    // A session another machine ran names a folder there, whatever is at that path here.
    const elsewhere = repo.worktree("1-ffffffff", "sail/1-ffffffff");
    sessionsThere(pair, [
      [empty, "not_running"],
      [unpushed, "not_running"],
      [dirty, "not_running"],
      [repo.repo, "not_running"],
      [open, "idle"],
      [fresh, null],
      [elsewhere, "not_running", { id: "another-machine", name: "another" }],
    ]);
    // Its status is read from that machine, as ended: only which machine it ran on keeps it.
    const theirs = board.services.tasks
      .summary(task.id)
      .links.find((l) => l.kind === "agent_session" && l.ref.cwd === elsewhere)!;
    board.services.links.setSnapshot(theirs.id, { status: "not_running", inApp: false } as never);
    finish(pair, "wont_do");

    await pair.handBack();

    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(existsSync(empty)).toBe(false);
    expect(repo.git(repo.repo, "branch", "--list", "sail/1-aaaaaaaa")).toBe("");
    expect(existsSync(unpushed)).toBe(true);
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(join(repo.repo, "README.md"))).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
    const released = board.services.tasks.detail(task.id).events.find((e) => e.type === "released");
    expect(released?.payload).toMatchObject({
      handedBack: "wont_do",
      kept: expect.arrayContaining([
        { path: unpushed, why: "unpushed" },
        { path: dirty, why: "dirty" },
      ]),
    });
    expect(released?.payload.kept).toHaveLength(2);
  });

  it("removes a worktree whose work is in the merged PR, though its branch is on no branch of origin", async () => {
    const repo = repoWithWorktrees();
    const pair = await setup({ runnerWorktreesDir: repo.worktrees });
    const { board, task } = pair;
    const commit = (path: string, file: string) => {
      writeFileSync(join(path, file), `${file}\n`);
      repo.git(path, "add", ".");
      repo.git(path, "commit", "-m", file);
      return repo.git(path, "rev-parse", "HEAD");
    };
    // Squash-merged, its remote branch deleted: the commit is on no branch of origin, but it is the PR's head.
    const merged = repo.worktree("1-aaaaaaaa", "sail/1-aaaaaaaa");
    const head = commit(merged, "feature.txt");
    // Work beyond what merged: kept.
    const beyond = repo.worktree("1-bbbbbbbb", "sail/1-bbbbbbbb");
    commit(beyond, "other.txt");
    sessionsThere(pair, [
      [merged, "not_running"],
      [beyond, "not_running"],
    ]);
    const pr = board.services.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    board.services.links.setSnapshot(pr.id, {
      state: "merged",
      title: "Ship the thing",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "sail/1-aaaaaaaa",
      updatedAt: new Date().toISOString(),
      headOid: head,
    });
    finish(pair);

    await pair.handBack();

    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(existsSync(merged)).toBe(false);
    // Squashed, so git can't tell it merged: it goes by force all the same.
    expect(repo.git(repo.repo, "branch", "--list", "sail/1-aaaaaaaa")).toBe("");
    expect(existsSync(beyond)).toBe(true);
    const released = board.services.tasks.detail(task.id).events.find((e) => e.type === "released");
    expect(released?.payload).toMatchObject({ handedBack: "done", kept: [{ path: beyond, why: "unpushed" }] });
  });
});

describe("a task on a machine whose PR merged", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("has its machine remove the worktree that is in the PR while the task is still open there, once only, and no other", async () => {
    const repo = repoWithWorktrees();
    const pair = await setup({ runnerWorktreesDir: repo.worktrees });
    const { board, task } = pair;
    const merged = repo.worktree("1-aaaaaaaa", "sail/1-aaaaaaaa");
    writeFileSync(join(merged, "feature.txt"), "feature\n");
    repo.git(merged, "add", ".");
    repo.git(merged, "commit", "-m", "feature");
    const head = repo.git(merged, "rev-parse", "HEAD");
    // Another PR of the task's, still open: its work is pushed, so its worktree has nothing to lose, but its agent will
    // come back to it.
    const other = repo.worktree("1-bbbbbbbb", "sail/1-bbbbbbbb");
    writeFileSync(join(other, "other.txt"), "other\n");
    repo.git(other, "add", ".");
    repo.git(other, "commit", "-m", "other");
    repo.git(other, "push", "origin", "sail/1-bbbbbbbb");
    // Their agents' sessions ran there and have ended.
    const sessionIds = [SESSION, SESSION.replace(/.$/, "9")];
    [merged, other].forEach((cwd, i) =>
      board.services.links.add(
        task.id,
        {
          agentSession: {
            harness: "claude-code",
            sessionId: sessionIds[i]!,
            cwd,
            machine: { id: pair.runner.instanceId, name: "engine" },
          },
        },
        "claude",
      ),
    );
    vi.spyOn(pair.runner.integrations, "linkStatus").mockResolvedValue({
      sessions: sessionIds.map((sessionId) => ({
        sessionId,
        snapshot: { status: "not_running", inApp: false } as never,
      })),
      threads: [],
    });
    // Still In Progress (a Review task goes to Done once its PRs are finished, and is handed back then).
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    const pr = board.services.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    const snapshot = {
      title: "Ship the thing",
      checks: "passing" as const,
      reviewDecision: null,
      mergeable: "mergeable" as const,
      headRef: "sail/1-aaaaaaaa",
      updatedAt: new Date().toISOString(),
      headOid: head,
    };
    board.services.links.setSnapshot(pr.id, { ...snapshot, state: "open" });
    await pair.handBack();
    expect(pair.cleans()).toEqual([]);
    expect(existsSync(merged)).toBe(true);

    board.services.links.setSnapshot(pr.id, { ...snapshot, state: "merged" });
    await pair.handBack();

    // Still open and still on the machine: only its worktree went.
    expect(board.services.tasks.summary(task.id).status).toBe("in_progress");
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(pair.cleans()).toHaveLength(1);
    expect(existsSync(merged)).toBe(false);
    expect(existsSync(other)).toBe(true);
    await pair.handBack();
    expect(pair.cleans()).toHaveLength(1);
  });
});

describe("a task on a machine whose merged work can't be cleaned up there", () => {
  it("is asked again after a wait, not at every read of the machine's log", async () => {
    const pair = await setup();
    const { board, task, net, clock } = pair;
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    const pr = board.services.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    board.services.links.setSnapshot(pr.id, {
      title: "Ship the thing",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "sail/1-aaaaaaaa",
      updatedAt: new Date().toISOString(),
      headOid: "a".repeat(40),
      state: "merged",
    });
    net.rewrite = (path, res) => (path.endsWith("/clean") ? new Response("busy", { status: 500 }) : res);
    await pair.handBack();
    await pair.handBack();
    await pair.handBack();
    expect(pair.cleans()).toHaveLength(1);
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await pair.handBack();
    expect(pair.cleans()).toHaveLength(2);
  });
});

describe("a finished Cortex task on a machine", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("leaves the machine at once, which removes its worktrees with nothing to lose and keeps the rest", async () => {
    const repo = repoWithWorktrees();
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: repo.worktrees });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await runner.services.workingCopies.setCheckout(
      { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` },
      repo.repo,
    );
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const empty = repo.worktree("1-aaaaaaaa", "sail/1-aaaaaaaa");
    const unpushed = repo.worktree("1-bbbbbbbb", `${SESSION_BRANCH_PREFIX}1-bbbbbbbb`);
    writeFileSync(join(unpushed, "work.txt"), "work\n");
    repo.git(unpushed, "add", ".");
    repo.git(unpushed, "commit", "-m", "not pushed");
    // The sessions ran on the machine and are linked on Cortex, which the machine has no copy of the task for.
    const engine = { id: runner.instanceId, name: "engine" };
    [empty, unpushed].forEach((cwd, i) => {
      const sessionId = SESSION.replace(/.$/, String(i));
      board.services.links.add(
        task.id,
        { agentSession: { harness: "claude-code", sessionId, cwd, machine: engine } },
        "claude",
      );
    });
    board.services.tasks.move(task.id, { status: "done" }, "claude");

    await board.integrations.fleetSync.handBackFinished(machine.id);

    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    // Their status is the machine's to read: Cortex asked before it judged.
    expect(
      board.services.tasks.detail(task.id).links.flatMap((l) => (l.kind === "agent_session" ? [l.snapshot] : [])),
    ).toEqual([expect.objectContaining({ status: "unknown" }), expect.objectContaining({ status: "unknown" })]);
    expect(pair.net.sent).toContainEqual({ path: "/fleet/links/status", method: "POST" });
    expect(pair.net.sent).toContainEqual({ path: `/fleet/tasks/${task.id}/clean`, method: "POST" });
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(unpushed)).toBe(true);
    expect(existsSync(join(repo.repo, "README.md"))).toBe(true);
    const released = board.services.tasks.detail(task.id).events.find((e) => e.type === "released");
    expect(released?.payload).toMatchObject({ handedBack: "done", kept: [{ path: unpushed, why: "unpushed" }] });
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");
  });
});

describe("what a Cortex task's sessions on its machine are doing", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  async function cortexTask() {
    const repo = repoWithWorktrees();
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: repo.worktrees });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await runner.services.workingCopies.setCheckout(
      { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` },
      repo.repo,
    );
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const engine = { id: runner.instanceId, name: "engine" };
    const link = board.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: SESSION, cwd: repo.repo, machine: engine } },
      "claude",
    );
    board.services.tasks.move(task.id, { status: "done" }, "claude");
    return { ...pair, task, link, repo };
  }

  it("is read from the machine, and a busy one keeps the finished task there until it isn't", async () => {
    const { board, runner, machine, task, link, clock } = await cortexTask();
    const read = vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [{ sessionId: SESSION, snapshot: { status: "busy", inApp: false } }],
      threads: [],
    });

    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    const stored = board.services.links.get(link.id);
    expect(stored.kind === "agent_session" && stored.snapshot).toMatchObject({ status: "busy" });
    expect(read).toHaveBeenCalledWith({ sessions: [expect.objectContaining({ sessionId: SESSION })], threads: [] });

    read.mockResolvedValue({
      sessions: [{ sessionId: SESSION, snapshot: { status: "idle", inApp: false } }],
      threads: [],
    });
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("lets a finished task go when its project has no folder on the machine any more", async () => {
    const { board, runner, machine, task } = await cortexTask();
    vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({ sessions: [], threads: [] });
    vi.spyOn(runner.services.workingCopies, "carried").mockImplementation(() => {
      throw new AppError("CONFLICT", "App isn't set up on engine");
    });

    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("cleans up only the worktrees of runs sent to that machine, not a matching path from another", async () => {
    const pair = await cortexTask();
    const { board, runner, machine, task, addRunner, repo } = pair;
    vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({ sessions: [], threads: [] });
    const old = await addRunner("laptop");
    // The same folder name as on this machine: another machine's run named it there.
    const here = join(repo.worktrees, "repo", "1-aaaaaaaa");
    const s = board.services;
    const run = s.sail.record({
      automation: "start_planned",
      candidate: { dedupeKey: `start:${task.id}`, summary: "start", taskId: task.id, projectId: task.projectId },
      dryRun: false,
      ranOn: old.machine.id,
    })!;
    s.sail.start(run.id);
    s.sail.update(run.id, { worktreePath: here });
    s.sail.finish(run.id, { status: "succeeded" });
    const cleaned: string[][] = [];
    const clean = runner.integrations.runnerHost.release.clean.bind(runner.integrations.runnerHost.release);
    vi.spyOn(runner.integrations.runnerHost.release, "clean").mockImplementation((request) => {
      cleaned.push(request.worktrees ?? []);
      return clean(request);
    });
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(s.holds.get(task.id)).toBeNull();
    expect(cleaned).toEqual([[]]);
  });

  it("judges nothing when the machine can't say", async () => {
    const { board, runner, machine, task } = await cortexTask();
    vi.spyOn(runner.integrations, "linkStatus").mockRejectedValue(new Error("no"));

    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
  });
});

describe("where a task ran", () => {
  it("survives the hand-back and a restore on another board, without the machine's id", async () => {
    const pair = await setup();
    finish(pair);
    await pair.handBack();
    const dump = pair.board.services.backup.dump();
    // Its approval still says which machine it was for.
    const rows = dump.tasks.map(({ task, ...rest }) => ({ ...rest, task: { ...task, approval_json: null } }));
    expect(JSON.stringify(rows)).not.toContain(pair.machine.id);

    const other = createTestHarness();
    other.services.backup.restoreBoard(dump, { attachmentsFrom: null });
    expect(other.services.tasks.summary(pair.task.id).ranOn).toEqual({
      machineId: null,
      machineName: "engine",
      prefix: pair.machine.prefix,
    });
  });
});

describe("late replies while a task comes back", () => {
  const busy = { status: "busy" as const, inApp: false };
  const addSession = (pair: Awaited<ReturnType<typeof setup>>, id: string = crypto.randomUUID()) =>
    pair.board.services.links.add(
      pair.task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: id,
          cwd: "/data/worktrees/app/1-abcd",
          machine: { id: pair.runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );

  it("keeps the hold of a task reopened while its machine cleans up", async () => {
    const pair = await setup();
    const { board, task, net } = pair;
    finish(pair);
    net.answering = async (path) => {
      if (!path.endsWith("/clean")) return;
      net.answering = null;
      board.services.tasks.move(task.id, { status: "in_progress" }, "user");
    };
    await pair.handBack();
    const detail = board.services.tasks.detail(task.id);
    expect(detail.status).toBe("in_progress");
    expect(detail.hold).not.toBeNull();
  });

  it("keeps a task reopened and reassigned meanwhile on its new machine", async () => {
    const pair = await setup();
    const { board, task, net, addRunner, project } = pair;
    const second = await addRunner("second");
    const dir = mkdtempSync(join(tmpdir(), "second-"));
    dirs.push(dir);
    await second.app.services.workingCopies.setCheckout(
      { id: project.id, title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" },
      dir,
    );
    await board.integrations.fleet.check(second.machine.id);
    finish(pair);
    const moving: { done: Promise<unknown> | null } = { done: null };
    net.answering = async (path) => {
      if (!path.endsWith("/clean")) return;
      net.answering = null;
      board.services.tasks.move(task.id, { status: "in_progress" }, "user");
      moving.done = asOwner(() => board.integrations.fleetSync.reassign(task.id, second.machine.id, "user"));
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await pair.handBack();
    await moving.done;
    expect(board.services.tasks.detail(task.id).hold?.machineId).toBe(second.machine.id);
  });

  it("doesn't bring back a released machine's busy session with a late status", async () => {
    const pair = await setup();
    const { board, runner, task, net } = pair;
    const link = addSession(pair);
    const current = () => {
      const [first] = board.services.tasks.summary(task.id).links;
      return first?.kind === "agent_session" ? first.snapshot?.status : undefined;
    };
    board.services.links.setSnapshot(link.id, busy);
    vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [{ sessionId: link.kind === "agent_session" ? link.ref.sessionId : "", snapshot: busy }],
      threads: [],
    });
    net.answering = async (path) => {
      if (path === "/fleet/links/status")
        await asOwner(() => board.integrations.fleetSync.release(task.id, {}, "user"));
    };
    await pair.handBack();
    await pair.handBack();
    expect(current()).toBe("unknown");
  });

  /** Two sessions there with one id, a busy Claude Code one and an idle Codex one, and what is stored of each. */
  const sharedId = (pair: Awaited<ReturnType<typeof setup>>) => {
    const { links } = pair.board.services;
    const machine = { id: pair.runner.instanceId, name: "engine" };
    const [claude, codex] = (["claude-code", "codex"] as const).map((harness) =>
      links.add(pair.task.id, { agentSession: { harness, sessionId: SESSION, cwd: "/work", machine } }, "claude"),
    );
    const status = (id: string) => (links.get(id) as { snapshot: { status: string } | null }).snapshot?.status;
    return () => [status(claude!.id), status(codex!.id)];
  };
  const idle = { status: "idle" as const, inApp: false };

  // A runner from before it said whose status each is answers with the ids alone.
  it.each(["a runner", "an older runner"])(
    "tells two harnesses' sessions with one id apart with %s, and keeps a finished task while one works",
    async (which) => {
      const pair = await setup();
      const statuses = sharedId(pair);
      let claude: typeof busy | typeof idle = busy;
      vi.spyOn(pair.runner.integrations, "linkStatus").mockImplementation((request) =>
        Promise.resolve({
          sessions: request.sessions.map(({ harness, sessionId }) => ({
            sessionId,
            ...(which === "a runner" ? { harness } : {}),
            snapshot: harness === "codex" ? idle : claude,
          })),
          threads: [],
        }),
      );
      finish(pair);
      await pair.handBack();
      expect(statuses()).toEqual(["busy", "idle"]);
      expect(pair.board.services.tasks.summary(pair.task.id).hold).not.toBeNull();

      claude = idle;
      await pair.handBack();
      expect(pair.board.services.tasks.summary(pair.task.id).hold).toBeNull();
    },
  );

  it("stores no status of a thread that only shares its id with one of another T3 Code's", async () => {
    const pair = await setup();
    const { links } = pair.board.services;
    const machine = { id: pair.runner.instanceId, name: "engine" };
    const [here, elsewhere] = ["env", "another"].map((environmentId) =>
      links.add(pair.task.id, { t3Thread: { environmentId, threadId: "th", machine } }, "claude"),
    );
    vi.spyOn(pair.runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [],
      threads: [{ threadId: "th", snapshot: { title: "Ship it", status: "working", lastActivityAt: null } }],
      environmentId: "env",
    });
    await pair.handBack();
    expect(links.get(here!.id)).toMatchObject({ snapshot: { status: "working" } });
    expect(links.get(elsewhere!.id)).toMatchObject({ snapshot: null });
  });

  it("lets nothing of a task go while its machine can't read the task's T3 Code thread", async () => {
    const pair = await setup();
    const { board, runner, task, cleans, handBack } = pair;
    const { links } = board.services;
    const machine = { id: runner.instanceId, name: "engine" };
    const link = links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th", machine } }, "claude");
    const session = links.add(
      task.id,
      { agentSession: { harness: "codex", sessionId: SESSION, cwd: "/work", machine } },
      "codex",
    );
    let thread: "idle" | "working" | null = "idle";
    vi.spyOn(runner.integrations, "linkStatus").mockImplementation(() =>
      Promise.resolve({
        sessions: [{ sessionId: SESSION, harness: "codex", snapshot: idle }],
        ...(thread
          ? {
              threads: [{ threadId: "th", snapshot: { title: "Ship it", status: thread, lastActivityAt: null } }],
              environmentId: "env",
            }
          : { threads: [], threadsUnread: true }),
      }),
    );
    await handBack();
    expect(links.get(link.id)).toMatchObject({ snapshot: { status: "idle" } });

    // Its PR merged while T3 Code there can't be asked: the thread stored as idle may be at work by now.
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    const pr = links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    links.setSnapshot(pr.id, {
      state: "merged",
      title: "Ship the thing",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "sail/1-aaaaaaaa",
      updatedAt: new Date().toISOString(),
      headOid: "a".repeat(40),
    });
    thread = null;
    links.setSnapshot(session.id, null);
    await handBack();
    expect(links.get(session.id)).toMatchObject({ snapshot: { status: "idle" } });
    expect(cleans()).toHaveLength(0);

    finish(pair);
    await handBack();
    thread = "working";
    await handBack();
    expect(cleans()).toHaveLength(0);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    thread = "idle";
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("drops the answer of a machine a session or thread was linked away from while it was asked", async () => {
    const pair = await setup();
    const { board, runner, task, net } = pair;
    const { links } = board.services;
    const link = (machine: { id: string; name: string }) => [
      links.add(task.id, { agentSession: { harness: "codex", sessionId: SESSION, cwd: "/work", machine } }, "codex"),
      links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th", machine } }, "codex"),
    ];
    const before = link({ id: runner.instanceId, name: "engine" });
    const thread = { title: "Ship it", status: "working" as const, settled: false, archived: false };
    vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [{ sessionId: SESSION, harness: "codex", snapshot: busy }],
      threads: [{ threadId: "th", snapshot: { ...thread, lastActivityAt: null, model: null, branch: null } }],
    });
    await pair.handBack();
    for (const { id } of before) expect(links.get(id)).toMatchObject({ snapshot: expect.anything() });

    net.answering = async (path) => {
      if (path === "/fleet/links/status") link({ id: "another", name: "shuttle" });
    };
    await pair.handBack();
    for (const { id } of before) {
      expect(links.get(id)).toMatchObject({ ref: { machine: { id: "another" } }, snapshot: null });
    }
    expect(links.get(before[1]!.id).label).toBe("Ship it");
  });

  /** Every session asked about is idle, and `added` runs once as the machine answers `path`. */
  const idleWhile = (pair: Awaited<ReturnType<typeof setup>>, path: string, added: () => void) => {
    vi.spyOn(pair.runner.integrations, "linkStatus").mockImplementation((request) =>
      Promise.resolve({
        threads: [],
        sessions: request.sessions.map(({ sessionId }) => ({
          sessionId,
          snapshot: { status: "idle" as const, inApp: false },
        })),
      }),
    );
    let once = false;
    pair.net.answering = async (asked) => {
      if (asked === path && !once) {
        once = true;
        added();
      }
    };
  };

  it("keeps a finished task whose machine started a session while its sessions were read", async () => {
    const pair = await setup();
    addSession(pair);
    idleWhile(pair, "/fleet/links/status", () => addSession(pair));
    finish(pair);
    await pair.handBack();
    // The new session was never asked about: nothing says it is idle.
    expect(pair.board.services.tasks.summary(pair.task.id).hold).not.toBeNull();
  });

  it("keeps a finished task whose machine started a session while it cleaned up", async () => {
    const pair = await setup();
    addSession(pair);
    idleWhile(pair, `/fleet/tasks/${pair.task.id}/clean`, () => addSession(pair));
    finish(pair);
    await pair.handBack();
    expect(pair.board.services.tasks.summary(pair.task.id).hold).not.toBeNull();
  });

  it("asks about every held session, past 500, before it cleans up", async () => {
    const pair = await setup();
    const { board, runner, task } = pair;
    for (let i = 0; i < 501; i++) addSession(pair);
    const lastLink = board.services.tasks.summary(task.id).links.at(-1);
    const last = lastLink?.kind === "agent_session" ? lastLink.ref.sessionId : "";
    const seen = new Set<string>();
    vi.spyOn(runner.integrations, "linkStatus").mockImplementation((request) =>
      Promise.resolve({
        threads: [],
        sessions: request.sessions.map(({ sessionId }) => {
          seen.add(sessionId);
          return { sessionId, snapshot: sessionId === last ? busy : { status: "idle" as const, inApp: false } };
        }),
      }),
    );
    finish(pair);
    await pair.handBack();
    expect(seen.has(last)).toBe(true);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
  }, 30_000);

  it("keeps a second give-up pending after the first one's late reply", async () => {
    const { board, machine, task, net, handBack, clock } = await setup();
    const { fleetSync } = board.integrations;
    let open!: () => void;
    let started!: () => void;
    const began = { promise: new Promise<void>((resolve) => (started = resolve)), resolve: () => started() };
    const resume = { promise: new Promise<void>((resolve) => (open = resolve)), resolve: () => open() };
    let replies = 0;
    net.answering = async (path) => {
      if (path.endsWith("/give-up") && ++replies === 1) {
        began.resolve();
        await resume.promise;
      }
    };
    const back = () => asOwner(() => fleetSync.pullBack(task.id, {}, "user"));
    await back();
    await began.promise;
    clock.now = new Date(clock.now.getTime() + 1000);
    await asOwner(() => fleetSync.handOver(task.id, machine.id, "user"));
    clock.now = new Date(clock.now.getTime() + 1000);
    await back();
    const marked = () => board.services.holds.toGiveUp(machine.id).includes(task.id);
    expect(marked()).toBe(true);
    resume.resolve();
    // The first reply clears only its own loss: the second is told, and its reply clears it.
    await handBack();
    await vi.waitFor(() => expect(replies).toBe(2), SERVER_WAIT);
    await vi.waitFor(() => expect(marked()).toBe(false), SERVER_WAIT);
    expect(marked()).toBe(false);
  });
});

describe("a held task put back from a backup", () => {
  it("has its machine told to stop when restored with force", async () => {
    const { board, machine, task, net, handBack } = await setup({ boardRole: "cortex" });
    const s = board.services;
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    asOwner(() => s.backup.restoreTask(s.backup.dump(), task.number, { force: true, actor: "user" }));
    await handBack();
    expect(s.holds.get(task.id)).toBeNull();
    // Told by the pass, not waited for there: once, and the loss is cleared by its answer.
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).not.toContain(task.id), SERVER_WAIT);
    expect(net.sent.filter((r) => r.path.endsWith("/give-up") && r.path.includes(task.id))).toHaveLength(1);
  });

  it("leaves the hold and its generation alone when the restore is refused", async () => {
    const { board, machine, task } = await setup({ boardRole: "cortex" });
    const s = board.services;
    const before = s.holds.generation(task.id);
    expect(() => asOwner(() => s.backup.restoreTask(s.backup.dump(), task.number, { actor: "user" }))).toThrow(
      "still on the board",
    );
    expect(s.holds.get(task.id)?.machineId).toBe(machine.id);
    // A start on its way to the machine still goes: nothing ended the hold.
    expect(s.holds.generation(task.id)).toBe(before);
  });

  it("leaves a start on its way going when SQLite rolls a forced restore back by itself", async () => {
    const { board, machine, task } = await setup({ boardRole: "cortex" });
    const s = board.services;
    const bound = board.integrations.remoteWork.bindTask(machine.id, task.id);
    const dump = s.backup.dump();
    const bundle = dump.tasks.find((b) => b.task.id === task.id)!;
    bundle.task = { ...bundle.task, title: "x".repeat(2_000_000) };
    // No room for the task's row: SQLite ends the transaction itself (SQLITE_FULL), after the hold was ended.
    const pages = (board.db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    board.db.exec(`PRAGMA max_page_count = ${pages}`);
    try {
      expect(() => asOwner(() => s.backup.restoreTask(dump, task.number, { force: true, actor: "user" }))).toThrow(
        /full/i,
      );
    } finally {
      board.db.exec("PRAGMA max_page_count = 1073741823");
    }
    expect(s.holds.get(task.id)?.machineId).toBe(machine.id);
    expect(() => bound.check()).not.toThrow();
  });

  it("leaves a start on its way to the machine going when a forced restore fails after it ended the hold", async () => {
    const { board, machine, task } = await setup({ boardRole: "cortex" });
    const s = board.services;
    const bound = board.integrations.remoteWork.bindTask(machine.id, task.id);
    bound.check();
    const dump = s.backup.dump();
    // A column the board doesn't have: refused only as the task's row goes back in, after its hold was ended.
    const bundle = dump.tasks.find((b) => b.task.id === task.id)!;
    bundle.task = { ...bundle.task, extra: "x" };
    expect(() => asOwner(() => s.backup.restoreTask(dump, task.number, { force: true, actor: "user" }))).toThrow(
      /unknown column tasks\.extra/,
    );
    expect(s.holds.get(task.id)?.machineId).toBe(machine.id);
    // Rolled back with the write: the start still finds the hold it set out under.
    expect(() => bound.check()).not.toThrow();
  });

  it("has its machine told to stop a task the restored board lacks, by its id", async () => {
    const pair = await setup();
    const { board, machine, net, handBack, project } = pair;
    const s = board.services;
    const dump = s.backup.dump();
    const later = asOwner(() =>
      s.tasks.create({
        projectId: project.id,
        title: "Newer",
        plan: { phases: [{ title: "B", steps: [{ title: "S" }] }] },
      }),
    );
    await asOwner(() => board.integrations.fleetSync.handOver(later.id, machine.id, "user"));
    asOwner(() => s.backup.restoreBoard(dump, { attachmentsFrom: null }));
    expect(() => s.tasks.summary(later.id)).toThrow("Task not found");
    expect(s.holds.toGiveUp(machine.id)).toContain(later.id);
    const stopped = vi.spyOn(pair.runner.integrations.runnerHost.stopper, "stop");
    await handBack();
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).not.toContain(later.id), SERVER_WAIT);
    expect(net.sent.filter((r) => r.path === `/fleet/tasks/${later.id}/give-up`)).toHaveLength(1);
    // Only what was sent before the loss, at its count.
    expect(stopped).toHaveBeenCalledWith(later.id, expect.any(String), [], expect.any(Number));
  });

  it("forgets a task's gone record once the task is back and handed to that machine again", async () => {
    const pair = await setup();
    const { board, machine, project } = pair;
    const s = board.services;
    const without = s.backup.dump();
    const later = asOwner(() =>
      s.tasks.create({
        projectId: project.id,
        title: "Newer",
        plan: { phases: [{ title: "B", steps: [{ title: "S" }] }] },
      }),
    );
    await asOwner(() => board.integrations.fleetSync.handOver(later.id, machine.id, "user"));
    const withIt = s.backup.dump();
    await pair.link(false);
    asOwner(() => s.backup.restoreBoard(without, { attachmentsFrom: null }));
    expect(board.db.prepare("SELECT task_id FROM gone_holds").all()).toEqual([{ task_id: later.id }]);
    // Back from a backup that has it: no longer gone, but still lost there, and told so.
    asOwner(() => s.backup.restoreTask(withIt, later.number, { actor: "user" }));
    expect(board.db.prepare("SELECT task_id FROM gone_holds").all()).toEqual([]);
    expect(s.holds.toGiveUp(machine.id)).toContain(later.id);
    // Handed to it again before it was reached: it goes on with it there, told of nothing.
    await pair.link(true);
    await asOwner(() => board.integrations.fleetSync.handOver(later.id, machine.id, "user"));
    expect(s.holds.toGiveUp(machine.id)).not.toContain(later.id);
  });

  it("forgets what a replaced install was still to be told was gone", async () => {
    const pair = await setup();
    const { board, machine, project } = pair;
    const s = board.services;
    const without = s.backup.dump();
    const later = asOwner(() =>
      s.tasks.create({
        projectId: project.id,
        title: "Newer",
        plan: { phases: [{ title: "B", steps: [{ title: "S" }] }] },
      }),
    );
    await asOwner(() => board.integrations.fleetSync.handOver(later.id, machine.id, "user"));
    asOwner(() => s.backup.restoreBoard(without, { attachmentsFrom: null }));
    expect(s.holds.toGiveUp(machine.id)).toContain(later.id);
    s.holds.comeBackReplaced(machine.id, "user");
    expect(s.holds.toGiveUp(machine.id)).not.toContain(later.id);
  });

  it("stops a session the restored board never had, on a task it lacks, even after a restart", async () => {
    const pair = await setup();
    const { board, machine, handBack, project, runner } = pair;
    const s = board.services;
    const dump = s.backup.dump();
    const later = asOwner(() =>
      s.tasks.create({
        projectId: project.id,
        title: "Newer",
        plan: { phases: [{ title: "B", steps: [{ title: "S" }] }] },
      }),
    );
    await asOwner(() => board.integrations.fleetSync.handOver(later.id, machine.id, "user"));
    s.links.add(
      later.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: SESSION,
          cwd: "/w",
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    asOwner(() => s.backup.restoreBoard(dump, { attachmentsFrom: null }));
    // Kept in the database, not in memory: a restart before the machine is reached still tells it.
    expect(board.db.prepare("SELECT task_id FROM gone_holds").all()).toEqual([{ task_id: later.id }]);
    const stopped = vi.spyOn(runner.integrations.runnerHost.stopper, "stop");
    await handBack();
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).not.toContain(later.id), SERVER_WAIT);
    const links = stopped.mock.calls.find(([id]) => id === later.id)?.[2] ?? [];
    expect(links.map((l) => (l.kind === "agent_session" ? l.ref.sessionId : l.id))).toContain(SESSION);
  });

  /**
   * A board and machine where a Claude Code session runs in a worktree made for the task on the machine (its pid alive
   * there): ending it asks the machine's process probe to end that pid, which `ended` records.
   */
  type Restore = (
    s: Awaited<ReturnType<typeof setup>>["board"]["services"],
    dump: ReturnType<Awaited<ReturnType<typeof setup>>["board"]["services"]["backup"]["dump"]>,
    number: number,
  ) => void;
  const restoredTwice = async (restore: Restore) => {
    const root = mkdtempSync(join(tmpdir(), "restored-session-"));
    dirs.push(root);
    const claudeDir = join(root, ".claude");
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    const trees = join(root, "worktrees");
    const cwd = join(trees, "app-ship");
    mkdirSync(cwd, { recursive: true });
    const alive = [4242];
    const ended: number[] = [];
    const pair = await setup({
      boardRole: "cortex",
      runnerWorktreesDir: trees,
      runnerSessionDirs: {
        claudeDir,
        copilotDir: join(root, ".copilot"),
        antigravityDir: join(root, ".agy"),
        antigravityAppDir: join(root, ".agy-app"),
        codexHome: join(root, ".codex"),
      },
      runner: {
        processProbe: {
          isAlive: (pid) => alive.includes(pid),
          startTimes: () => Promise.resolve(null),
          lockHolders: async () => null,
          about: async () => new Map(),
          cwd: async () => null,
          args: async () => null,
          end: (pid) => {
            ended.push(pid);
            alive.splice(alive.indexOf(pid), 1);
          },
        },
      },
    });
    const { board, machine, task, runner, handBack } = pair;
    const s = board.services;
    writeFileSync(
      join(claudeDir, "sessions", "4242.json"),
      JSON.stringify({ pid: 4242, sessionId: SESSION, cwd, status: "busy", entrypoint: "cli" }),
    );
    // Taken before the session was linked: the backup's copy of the task lacks it.
    const dump = s.backup.dump();
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: SESSION,
          cwd,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    // Twice before the machine is reached: the second must still know of the session the first took away.
    await pair.link(false);
    restore(s, dump, task.number);
    restore(s, dump, task.number);
    expect(ended).toEqual([]);
    await pair.link(true);
    await handBack();
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).toEqual([]), SERVER_WAIT);
    return ended;
  };

  it("ends a session the backup lacks after the task is restored twice before its machine is reached", async () => {
    const ended = await restoredTwice((s, dump, number) =>
      asOwner(() => s.backup.restoreTask(dump, number, { force: true, actor: "user" })),
    );
    expect(ended).toEqual([4242]);
  });

  it("ends a session the backup lacks after the board is restored twice before its machine is reached", async () => {
    const ended = await restoredTwice((s, dump) =>
      asOwner(() => s.backup.restoreBoard(dump, { attachmentsFrom: null })),
    );
    expect(ended).toEqual([4242]);
  });

  it("stops a session the backup's copy of a task lacks when it is restored with force", async () => {
    const pair = await setup({ boardRole: "cortex" });
    const { board, machine, task, handBack, runner } = pair;
    const s = board.services;
    const dump = s.backup.dump();
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: SESSION,
          cwd: "/w",
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    asOwner(() => s.backup.restoreTask(dump, task.number, { force: true, actor: "user" }));
    const stopped = vi.spyOn(runner.integrations.runnerHost.stopper, "stop");
    await handBack();
    await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).not.toContain(task.id), SERVER_WAIT);
    const links = stopped.mock.calls.find(([id]) => id === task.id)?.[2] ?? [];
    expect(links.map((l) => (l.kind === "agent_session" ? l.ref.sessionId : l.id))).toContain(SESSION);
  });
});
