import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { AppError } from "../../errors.ts";
import { SESSION_BRANCH_PREFIX } from "./runnerInteractive.ts";
import { HAND_BACK_RETRY_MS } from "./sync.ts";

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
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const task = board.services.tasks.create({
    projectId: project.id,
    title: "Ship the thing",
    plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
  });
  await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
  const handBack = () => board.integrations.fleetSync.handBackFinished(machine.id);
  const deletes = () => pair.net.sent.filter((r) => r.method === "DELETE" && r.path.startsWith("/fleet/tasks/"));
  return { ...pair, project, task, handBack, deletes };
}

/** Finishes the task on the machine, as its agent would, and lets the board read it. */
async function finishThere(pair: Awaited<ReturnType<typeof setup>>, how: "done" | "wont_do" = "done") {
  const { runner, task, sync } = pair;
  if (how === "done") runner.services.tasks.move(task.id, { status: "done" }, "claude");
  else runner.services.tasks.close(task.id, { resolution: "wont_do" }, "claude");
  await sync();
}

const SESSION = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";

describe("handing a finished task back", () => {
  it("takes a Done task back by itself, says so in one line, and keeps where it ran", async () => {
    const pair = await setup();
    const { board, runner, task, handBack, machine } = pair;
    await finishThere(pair);
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    await handBack();

    const back = board.services.tasks.detail(task.id);
    expect(back.hold).toBeNull();
    expect(back.status).toBe("done");
    expect(back.ranOn).toEqual({ machineId: machine.id, machineName: "engine", prefix: machine.prefix });
    const released = back.events.filter((e) => e.type === "released");
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ actor: "engine", payload: { handedBack: "done", kept: [] } });
    // Nothing else: no run-on change (a reopened task follows its own or its project's choice), no attention.
    expect(back.events.some((e) => e.type === "run_on")).toBe(false);
    expect(back.attentionRequest).toBeNull();
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
  });

  it("is started by the board's own read of the machine's log", async () => {
    const pair = await setup();
    const { board, runner, task } = pair;
    runner.services.tasks.move(task.id, { status: "done" }, "claude");
    board.integrations.fleetSync.start();
    await vi.waitFor(() => expect(board.services.tasks.summary(task.id).hold).toBeNull(), { timeout: 10_000 });
    expect(board.services.tasks.detail(task.id).events.some((e) => e.type === "released")).toBe(true);
  });

  it("leaves a task that isn't finished where it is", async () => {
    const { board, runner, task, sync, handBack, deletes } = await setup();
    runner.services.tasks.move(task.id, { status: "review" }, "claude");
    await sync();
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(deletes()).toEqual([]);
  });

  it("waits while an agent's session there is busy, and takes it back once it isn't", async () => {
    const pair = await setup();
    const { board, runner, task, sync, handBack, deletes, clock } = pair;
    const link = runner.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: SESSION, cwd: "/elsewhere" } },
      "claude",
    );
    runner.services.links.setSnapshot(link.id, { status: "busy", inApp: false });
    await finishThere(pair);

    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    runner.services.links.setSnapshot(link.id, { status: "idle", inApp: false });
    await sync();
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(deletes().length).toBeGreaterThan(0);
  });

  it("is refused by the machine while something there still works on the task, and asked again later", async () => {
    const pair = await setup();
    const { board, runner, task, handBack, deletes, clock, sync } = pair;
    await finishThere(pair);
    // A job the board can't see from its copy of the task: only the machine knows it is going.
    let finish = () => {};
    runner.integrations.runnerHost.jobs.start({ id: "job-1", kind: "shell", taskId: task.id }, () => {
      return new Promise((resolve) => {
        finish = () => resolve(null);
      });
    });
    await Promise.resolve();

    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(deletes()).toHaveLength(1);
    expect(runner.services.workingCopies.role(task.id)).toBe("held");
    // Not asked again straight away.
    await handBack();
    expect(deletes()).toHaveLength(1);

    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await sync();
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("refuses on the machine when its copy isn't finished, whatever the board read", async () => {
    const { board, runner, task, machine } = await setup();
    const res = await board.integrations.fleet.request(machine.id, `/fleet/tasks/${task.id}?ifIdle=1&handBack=done`, {
      method: "DELETE",
    });
    expect(res.status).toBe(409);
    expect(runner.services.workingCopies.role(task.id)).toBe("held");
  });

  it("takes a task finished while the machine was away back once it is reached again", async () => {
    const pair = await setup();
    const { board, task, link, handBack, sync } = pair;
    await finishThere(pair);
    await link(false);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    await link(true);
    await sync();
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("runs one pass per machine at a time", async () => {
    const pair = await setup();
    await finishThere(pair);
    await Promise.all([pair.handBack(), pair.handBack()]);
    expect(pair.board.services.tasks.summary(pair.task.id).hold).toBeNull();
    expect(pair.deletes()).toHaveLength(1);
  });

  it("leaves a machine from before hand-backs alone: the user pulls its tasks back", async () => {
    const pair = await setup();
    const { board, net, machine, task, handBack, deletes } = pair;
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "releaseIfIdle") });
    };
    await pair.link(true);
    await board.integrations.fleet.check(machine.id);
    await finishThere(pair);
    await handBack();
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();
    expect(deletes()).toEqual([]);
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

describe("cleaning up a finished task's worktrees on the machine", () => {
  it("removes those with nothing to lose, keeps those with work, and never touches the checkout", async () => {
    const repo = repoWithWorktrees();
    const pair = await setup({ runnerWorktreesDir: repo.worktrees });
    const { board, runner, task } = pair;
    const empty = repo.worktree("1-aaaaaaaa", "sail/1-aaaaaaaa");
    const unpushed = repo.worktree("1-bbbbbbbb", `${SESSION_BRANCH_PREFIX}1-bbbbbbbb`);
    writeFileSync(join(unpushed, "work.txt"), "work\n");
    repo.git(unpushed, "add", ".");
    repo.git(unpushed, "commit", "-m", "not pushed");
    const dirty = repo.worktree("1-cccccccc", "sail/1-cccccccc");
    writeFileSync(join(dirty, "scratch.txt"), "uncommitted\n");
    // A session still open at its prompt: its folder stays, though it has nothing to lose.
    const open = repo.worktree("1-dddddddd", "sail/1-dddddddd");
    const sessions = [empty, unpushed, dirty, repo.repo, open];
    const links = sessions.map((cwd, i) => {
      const id = runner.services.links.add(
        task.id,
        { agentSession: { harness: "claude-code", sessionId: SESSION.replace(/.$/, String(i)), cwd } },
        "claude",
      ).id;
      runner.services.links.setSnapshot(id, { status: "not_running", inApp: false });
      return id;
    });
    runner.services.links.setSnapshot(links[4]!, { status: "idle", inApp: false });
    // Linked a moment ago, its status not read yet: its new worktree stays too.
    const fresh = repo.worktree("1-eeeeeeee", "sail/1-eeeeeeee");
    runner.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: SESSION.replace(/.$/, "9"), cwd: fresh } },
      "claude",
    );
    await finishThere(pair, "wont_do");

    await pair.handBack();

    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(existsSync(empty)).toBe(false);
    expect(repo.git(repo.repo, "branch", "--list", "sail/1-aaaaaaaa")).toBe("");
    expect(existsSync(unpushed)).toBe(true);
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(join(repo.repo, "README.md"))).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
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
    const { board, runner, task } = pair;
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
    [merged, beyond].forEach((cwd, i) => {
      const link = runner.services.links.add(
        task.id,
        { agentSession: { harness: "claude-code", sessionId: SESSION.replace(/.$/, String(i)), cwd } },
        "claude",
      );
      runner.services.links.setSnapshot(link.id, { status: "not_running", inApp: false });
    });
    runner.services.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    await finishThere(pair);
    const prLink = board.services.tasks.detail(task.id).links.find((l) => l.kind === "pr")!;
    board.services.links.setSnapshot(prLink.id, {
      state: "merged",
      title: "Ship the thing",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "sail/1-aaaaaaaa",
      updatedAt: new Date().toISOString(),
      headOid: head,
    });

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

describe("a finished Cortex task on a machine", () => {
  it("leaves the machine at once, which removes its worktrees with nothing to lose and keeps the rest", async () => {
    const repo = repoWithWorktrees();
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: repo.worktrees });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    runner.services.workingCopies.setCheckout(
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

describe("what a Cortex task's sessions on its machine are doing", () => {
  async function cortexTask() {
    const repo = repoWithWorktrees();
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerWorktreesDir: repo.worktrees });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    runner.services.workingCopies.setCheckout(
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
    return { ...pair, task, link };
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
    await finishThere(pair);
    await pair.handBack();
    const dump = pair.board.services.backup.dump();
    expect(JSON.stringify(dump)).not.toContain(pair.machine.id);

    const other = createTestHarness();
    other.services.backup.restoreBoard(dump, { attachmentsFrom: null });
    expect(other.services.tasks.summary(pair.task.id).ranOn).toEqual({
      machineId: null,
      machineName: "engine",
      prefix: pair.machine.prefix,
    });
  });
});
