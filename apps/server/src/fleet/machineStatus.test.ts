import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("asking a Cortex task's machine what it has of the task's code", () => {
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
