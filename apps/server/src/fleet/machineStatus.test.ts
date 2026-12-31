import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLEET_STATUS_PATH, READING_STALE_AFTER_MS, SAIL_START_PLANNED } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { canonicalPath } from "../sail/worktrees.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { machineStatusText } from "../mcp/runTools.ts";
import { codeStateRefusal, taskCodeState } from "../integrations/git/codeState.ts";

// What the machine a Cortex task runs on has of its code (Orchestrate's machine_status): Cortex asks, carrying the task,
// and the machine reads its own git, with no copy of the task there (ADR 0042).

const stops: Array<() => void> = [];
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const stop of stops.splice(0)) stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoWithWorktrees() {
  const root = mkdtempSync(join(tmpdir(), "machine-status-"));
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
  board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
  return { ...pair, repo, project, task };
}

describe("what kind of computer a machine is", () => {
  it("is kept as the machine last said it, and unknown for an older one that never did", async () => {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine, net } = pair;
    const shown = () => board.integrations.fleet.list().machines[0]!;
    const saying = async (kind?: string) => {
      net.rewrite = async (path, res) => {
        if (path !== FLEET_STATUS_PATH) return res;
        const { kind: _, ...status } = (await res.json()) as Record<string, unknown>;
        return Response.json(kind ? { ...status, kind } : status);
      };
      await board.integrations.fleet.check(machine.id);
      return shown();
    };
    expect(await saying()).toMatchObject({ connection: "connected", takesWork: "yes", kind: null });
    expect((await saying("laptop")).kind).toBe("laptop");
    // An answer that doesn't say, or says one this version doesn't know, changes nothing.
    expect((await saying()).kind).toBe("laptop");
    expect(await saying("toaster")).toMatchObject({ connection: "connected", kind: "laptop" });
  });
});

describe("asking a Cortex task's machine what it has of the task's code", () => {
  it("answers for a task it keeps no copy of: unpushed commits, uncommitted files and each branch's last commit", async () => {
    const { board, runner, repo, task, machine, net } = await cortexTask();
    const branch = `aboard/${task.number}-session`;
    const worktree = repo.worktree(`${task.number}-session`, branch);
    writeFileSync(join(worktree, "work.txt"), "work\n");
    repo.git(worktree, "add", ".");
    repo.git(worktree, "commit", "-m", "Add the work");
    writeFileSync(join(worktree, "scratch.txt"), "not committed\n");
    // The session ran on the machine and is linked on Cortex only.
    board.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
          cwd: worktree,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );

    const status = await board.integrations.remoteWork.codeState(task.id);

    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");
    expect(net.sent).toContainEqual({ path: `/fleet/tasks/${task.id}/code`, method: "POST" });
    expect(status).toMatchObject({ kind: "answered", machine: { id: machine.id, name: "engine" } });
    if (status.kind !== "answered") throw new Error("unreachable");
    expect(status.state.unpushed).toEqual([{ branch, commits: 1 }]);
    // Compared by the real path: Windows may spell the folder by its short (8.3) name.
    expect(status.state.dirty.map((d) => ({ ...d, path: canonicalPath(d.path) }))).toEqual([
      { path: canonicalPath(worktree), branch, files: 1 },
    ]);
    expect(status.state.lastCommits).toEqual([{ branch, at: expect.any(String), subject: "Add the work" }]);
    expect(Number.isNaN(Date.parse(status.state.lastCommits![0]!.at))).toBe(false);
  });

  it("answers nothing of the code where the project has no folder on the machine", async () => {
    const { board, runner, task } = await cortexTask();
    vi.spyOn(runner.services.workingCopies, "carried").mockImplementation(() => {
      throw new AppError("CONFLICT", "App isn't set up on engine");
    });
    const status = await board.integrations.remoteWork.codeState(task.id);
    expect(status).toMatchObject({
      kind: "answered",
      state: { unpushed: [], dirty: [], lastCommits: [], noCheckout: true },
    });
  });

  it("says a machine is offline without asking it", async () => {
    const { board, task, machine, net } = await cortexTask();
    board.services.disconnects.disconnected(machine.id);
    const status = await board.integrations.remoteWork.codeState(task.id);
    expect(status).toMatchObject({ kind: "offline", machine: { id: machine.id, name: "engine" } });
    expect(net.sent).not.toContainEqual({ path: `/fleet/tasks/${task.id}/code`, method: "POST" });
  });

  it("says a machine that can't be reached didn't answer", async () => {
    const { board, task, net } = await cortexTask();
    net.up = false;
    const status = await board.integrations.remoteWork.codeState(task.id);
    expect(status).toMatchObject({ kind: "unanswered", machine: { name: "engine" } });
  });

  it("says a task runs on no machine", async () => {
    const { board, project } = await cortexTask();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const other = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Not sent", plan }));
    expect(await board.integrations.remoteWork.codeState(other.id)).toEqual({ kind: "no-machine" });
  });

  it("reads the worktree of the task's run there before any session is linked", async () => {
    const { board, machine, repo, task, project } = await cortexTask();
    const worktree = repo.worktree("pending", "feature");
    writeFileSync(join(worktree, "scratch.txt"), "edit");
    const s = board.services;
    const run = s.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${task.id}`, summary: "start", taskId: task.id, projectId: project.id },
      dryRun: false,
      ranOn: machine.id,
    })!;
    s.sail.start(run.id);
    s.sail.update(run.id, { worktreePath: worktree });
    const status = await board.integrations.remoteWork.codeState(task.id);
    expect(status.kind).toBe("answered");
    if (status.kind !== "answered") return;
    expect(status.state.dirty.map((d) => d.branch)).toEqual(["feature"]);
  });

  it("leaves out a folder a session on another machine names, whatever is at that path here", async () => {
    const { board, repo, task } = await cortexTask();
    const worktree = repo.worktree("other", "unrelated");
    writeFileSync(join(worktree, "scratch.txt"), "edit");
    board.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
          cwd: worktree,
          machine: { id: "different-instance", name: "laptop" },
        },
      },
      "claude",
    );
    const status = await board.integrations.remoteWork.codeState(task.id);
    expect(status.kind).toBe("answered");
    if (status.kind !== "answered") return;
    expect(status.state.dirty).toEqual([]);
  });
});

describe("what git couldn't read", () => {
  it("reads as unknown, never as clean or pushed", async () => {
    const root = mkdtempSync(join(tmpdir(), "state-"));
    dirs.push(root);
    const worktree = mkdtempSync(join(tmpdir(), "wt-"));
    dirs.push(worktree);
    const state = await taskCodeState({
      task: {
        links: [],
        integrationBranch: null,
        workingBranch: { name: "feature", base: null, setBy: "agent", setAt: "2026-12-01T00:00:00Z" },
      } as never,
      root,
      defaultBranch: "main",
      lastCommits: true,
      worktrees: [worktree],
      runGit: (args, cwd) => {
        if (args[0] === "status" || args[0] === "rev-list") {
          return Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to read index" });
        }
        const stdout = args[0] === "log" ? "2026-12-01T00:00:00Z\0edit" : cwd === worktree ? "feature" : "main";
        return Promise.resolve({ code: 0, stdout, stderr: "" });
      },
    });
    const answer = machineStatusText(
      "#1",
      { kind: "answered", machine: { id: "1", name: "engine" }, state },
      Date.now(),
    );
    expect(answer).not.toContain("Uncommitted changes: none.");
    expect(answer).not.toContain("all pushed");
    expect(answer).toContain("couldn't");
    expect(codeStateRefusal(state, "engine")).not.toBeNull();
  });

  it("reads a checkout whose git fails at every call as unknown, not as one without the task's branches", async () => {
    const root = mkdtempSync(join(tmpdir(), "state-"));
    dirs.push(root);
    mkdirSync(join(root, ".git"));
    const state = await taskCodeState({
      task: {
        links: [],
        integrationBranch: null,
        workingBranch: { name: "feature", base: null, setBy: "agent", setAt: "2026-12-01T00:00:00Z" },
      } as never,
      root,
      defaultBranch: "main",
      runGit: () => Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to read index" }),
    });
    const answer = machineStatusText(
      "#1",
      { kind: "answered", machine: { id: "1", name: "engine" }, state },
      Date.now(),
    );
    expect(answer).not.toContain("Uncommitted changes: none.");
    expect(answer).toContain("couldn't");
    expect(codeStateRefusal(state, "engine")).not.toBeNull();
  });

  it("takes a count git printed nothing for as unknown", async () => {
    const root = mkdtempSync(join(tmpdir(), "state-"));
    dirs.push(root);
    const state = await taskCodeState({
      task: {
        links: [],
        integrationBranch: null,
        workingBranch: { name: "feature", base: null, setBy: "agent", setAt: "2026-12-01T00:00:00Z" },
      } as never,
      root,
      defaultBranch: "main",
      runGit: (args) =>
        Promise.resolve({
          code: 0,
          stdout: args[0] === "rev-list" ? "" : args[0] === "worktree" ? "" : "main",
          stderr: "",
        }),
    });
    expect(state.unreadUnpushed).toEqual(["feature"]);
  });
});

describe("a machine that answers with nothing new", () => {
  const LOAD = { cpuBusy: 0.1, cpus: 4, memoryFree: 8e9, memoryTotal: 16e9 };

  it("is told to nobody, until something Sail can go by changed, its free slots too", async () => {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine, net } = pair;
    const { fleet } = board.integrations;
    const route = board.services.fleet.get(machine.id).routes[0]!;
    const deviceId = route.kind === "socket" ? route.deviceId : "";
    const answers = async () => {
      board.events.length = 0;
      await fleet.check(machine.id);
      return board.events.filter((e) => e.type === "fleet.changed").map((e) => e.onlyShown ?? false);
    };
    fleet.heartbeat(deviceId, { ...LOAD, freeSlots: 0 });
    await answers();
    // With many machines, telling the pages of each answer kept them reading. They show when one was last heard from
    // only once it is offline, which is told.
    expect(await answers()).toEqual([]);
    // Busier or not, it can take as much as before.
    fleet.heartbeat(deviceId, { ...LOAD, cpuBusy: 0.9, memoryFree: 2e9, freeSlots: 0 });
    expect(await answers()).toEqual([]);
    fleet.heartbeat(deviceId, { ...LOAD, freeSlots: 1 });
    expect(await answers()).toEqual([false]);
    expect(await answers()).toEqual([]);

    net.rewrite = async (path, res) =>
      path === FLEET_STATUS_PATH ? Response.json({ ...((await res.json()) as object), kind: "laptop" }) : res;
    expect(await answers()).toEqual([false]);
    expect(await answers()).toEqual([]);

    // Set on another board of the server, which tells its own pages only.
    board.services.machineTrust.set(machine.id, "full");
    expect(await answers()).toEqual([false]);
    expect(await answers()).toEqual([]);
  });

  it("is told to Sail when it becomes too loaded to be picked, and when it no longer is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine } = pair;
    const { fleet } = board.integrations;
    const route = board.services.fleet.get(machine.id).routes[0]!;
    const deviceId = route.kind === "socket" ? route.deviceId : "";
    const toldSail = async (load?: Partial<typeof LOAD>) => {
      if (load) fleet.heartbeat(deviceId, { ...LOAD, ...load, freeSlots: 1 });
      board.events.length = 0;
      await fleet.check(machine.id);
      return board.events.some((e) => e.type === "fleet.changed" && !e.onlyShown);
    };
    await toldSail({});
    expect(await toldSail({ cpuBusy: 0.94 })).toBe(false);
    expect(await toldSail({ cpuBusy: 0.95 })).toBe(true);
    expect(await toldSail({ cpuBusy: 0.99 })).toBe(false);
    expect(await toldSail({ cpuBusy: 0.5 })).toBe(true);
    expect(await toldSail({ memoryFree: 0.05 * LOAD.memoryTotal })).toBe(true);
    expect(await toldSail({ memoryFree: 0.01 * LOAD.memoryTotal })).toBe(false);
    // Too old to go by, which holds nothing back.
    vi.setSystemTime(Date.now() + READING_STALE_AFTER_MS + 1);
    expect(await toldSail()).toBe(true);
    expect(await toldSail()).toBe(false);
  });

  it("leaves what the board keeps of its tasks as it is, but for when it was last heard from", async () => {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, machine } = pair;
    const { fleet, holds } = board.services;
    await board.integrations.fleet.check(machine.id);
    const log = { epoch: "one", head: 0, entries: [] };
    holds.apply(machine.id, log);
    const stamp = board.services.backup.changes();
    const { lastSeenAt } = fleet.get(machine.id);
    pair.clock.now = new Date(pair.clock.now.getTime() + 30_000);
    await board.integrations.fleet.check(machine.id);
    holds.apply(machine.id, log);
    expect(fleet.get(machine.id).lastSeenAt! > lastSeenAt!).toBe(true);
    expect(board.services.backup.changes()).toBe(stamp);
  });
});
