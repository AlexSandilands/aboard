import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../backup/backup.ts";
import { codeStateRefusal, taskCodeState } from "./codeState.ts";
import { withMovedT3Branches, withOriginBranches } from "../agents/sessionLaunch.ts";

// What the machine with a task's code has that origin doesn't (#234), read with real git in a temporary repository.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
}

/** A clone of a bare origin with one commit on main, and a worktree on its own branch for the task. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "code-state-"));
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  const root = join(dir, "app");
  const worktree = join(dir, "wt");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, root], { stdio: "ignore" });
  writeFileSync(join(root, "README.md"), "hi\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "first");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "worktree", "add", "-q", "-b", "aboard/7-abc", worktree, "main");
  return { root, worktree };
}

const task = { links: [], integrationBranch: null };

describe("taskCodeState", () => {
  it("finds commits on the task's branch that origin doesn't have, then nothing once pushed", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
      worktrees: [worktree],
    });
    expect(state).toEqual({ branch: null, unpushed: [{ branch: "aboard/7-abc", commits: 1 }], dirty: [] });
    expect(codeStateRefusal(state, "engine")).toEqual({
      reason: "unpushed",
      headline: "1 commit on engine isn't pushed.",
      detail: "Push aboard/7-abc there first, then start again.",
    });

    git(worktree, "push", "-q", "origin", "aboard/7-abc");
    const pushed = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
      worktrees: [worktree],
    });
    expect(pushed.unpushed).toEqual([]);
    expect(codeStateRefusal(pushed, "engine")).toBeNull();
  });

  it("finds changes that aren't committed in the task's worktree", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    writeFileSync(join(worktree, "README.md"), "changed\n");
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
      worktrees: [worktree],
    });
    expect(state.dirty).toEqual([{ path: worktree, branch: "aboard/7-abc", files: 2 }]);
    expect(codeStateRefusal(state, "this machine")).toMatchObject({
      reason: "dirty",
      headline: "This machine has uncommitted changes on aboard/7-abc.",
    });
  });

  it("reads the project's own checkout only while it is on one of the task's branches", async () => {
    const { root } = repo();
    // A thread that once worked in the checkout, which is on main now with changes of its own.
    writeFileSync(join(root, "unrelated.txt"), "not the task's\n");
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
      worktrees: [root, `${root}${sep}`],
      lastCommits: true,
    });
    expect(state).toEqual({ branch: null, unpushed: [], dirty: [], lastCommits: [] });

    // On one of the task's branches, it is the task's: the next test.
  });

  it("counts a worktree named two ways once", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    // As Windows names one folder by its long and short (8.3) names: two spellings, one folder.
    const other = `${dirname(worktree)}${sep}.${sep}${basename(worktree)}${sep}`;
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
      worktrees: [worktree, other],
    });
    expect(state.dirty).toEqual([{ path: worktree, branch: "aboard/7-abc", files: 1 }]);
  });

  it("finds changes in the project's own checkout while it has the task's branch checked out", async () => {
    const { root } = repo();
    git(root, "checkout", "-q", "-b", "aboard/7-root");
    writeFileSync(join(root, "README.md"), "edited here\n");
    const pr = {
      kind: "pr",
      ref: { number: 9 },
      snapshot: { headRef: "aboard/7-root", state: "open", isCrossRepository: false },
      createdAt: "2026-11-01T00:00:00Z",
    };
    const state = await taskCodeState({
      task: { links: [pr as never], integrationBranch: null },
      root,
      defaultBranch: "main",
      runGit: defaultRunGit,
    });
    // Not pushed, so not a branch to carry on from; its changes still count.
    expect(state.branch).toBeNull();
    expect(state.dirty).toEqual([{ path: root, branch: "aboard/7-root", files: 1 }]);
  });

  it("names only a branch origin has to carry on from", async () => {
    const { root, worktree } = repo();
    const pr = (headRef: string) => ({
      kind: "pr",
      ref: { number: 9 },
      snapshot: { headRef, state: "open", isCrossRepository: false },
      createdAt: "2026-11-01T00:00:00Z",
    });
    const read = () =>
      taskCodeState({
        task: { links: [pr("aboard/7-abc") as never], integrationBranch: null },
        root,
        defaultBranch: "main",
        runGit: defaultRunGit,
        worktrees: [worktree],
      });
    // Branched from main and never pushed: nothing unpushed, and nothing on origin to start from either.
    expect(await read()).toEqual({ branch: null, unpushed: [], dirty: [] });
    git(worktree, "push", "-q", "origin", "aboard/7-abc");
    git(root, "fetch", "-q", "origin");
    expect((await read()).branch).toBe("aboard/7-abc");
  });

  it("reads a plain folder and a repository with no commits yet as having nothing left, not as unreadable", async () => {
    const plain = mkdtempSync(join(tmpdir(), "code-state-plain-"));
    dirs.push(plain);
    writeFileSync(join(plain, "notes.md"), "hi\n");
    const unborn = mkdtempSync(join(tmpdir(), "code-state-unborn-"));
    dirs.push(unborn);
    execFileSync("git", ["init", "-q", "-b", "main", unborn]);
    writeFileSync(join(unborn, "notes.md"), "hi\n");
    for (const root of [plain, unborn]) {
      const state = await taskCodeState({
        task,
        root,
        defaultBranch: "main",
        runGit: defaultRunGit,
        lastCommits: true,
      });
      expect(state).toEqual({ branch: null, unpushed: [], dirty: [], lastCommits: [] });
      expect(codeStateRefusal(state, "engine")).toBeNull();
    }
  });

  it("takes a checkout git can't read, with its .git still there, as unknown rather than a plain folder", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    writeFileSync(join(worktree, "b.txt"), "b\n");
    // A broken HEAD: git says the checkout isn't a repository, though its .git and the task's worktree are there.
    writeFileSync(join(root, ".git", "HEAD"), "not a ref\n");
    for (const worktrees of [[worktree], []]) {
      const state = await taskCodeState({ task, root, defaultBranch: "main", worktrees, runGit: defaultRunGit });
      expect(state.unreadDirty).toEqual([root]);
      expect(codeStateRefusal(state, "engine")).not.toBeNull();
    }
    // A plain folder holding a task worktree git can't read is unknown too.
    const plain = mkdtempSync(join(tmpdir(), "code-state-plain-"));
    dirs.push(plain);
    const listing = (args: string[], cwd: string) =>
      args[0] === "worktree"
        ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: not a git repository" })
        : defaultRunGit(args, cwd);
    const held = await taskCodeState({
      task,
      root: plain,
      defaultBranch: "main",
      worktrees: [worktree],
      runGit: listing,
    });
    expect(codeStateRefusal(held, "engine")).not.toBeNull();
  });

  it("takes a branch git failed to check for as unknown, not as one that isn't there", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      worktrees: [worktree],
      runGit: (args, cwd, env) =>
        args[0] === "rev-parse" && args[1] === "--verify" && args[3]?.startsWith("refs/heads/")
          ? Promise.reject(new Error("git rev-parse timed out"))
          : defaultRunGit(args, cwd, env),
    });
    expect(state.unreadUnpushed).toEqual(["aboard/7-abc"]);
    expect(codeStateRefusal(state, "engine")?.reason).toBe("unpushed");
  });

  it("finds the branch of a worktree whose HEAD git failed to read from the worktree list", async () => {
    const { root, worktree } = repo();
    writeFileSync(join(worktree, "a.txt"), "a\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      worktrees: [worktree],
      runGit: (args, cwd, env) =>
        args[0] === "rev-parse" && args.includes("HEAD")
          ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to read HEAD" })
          : defaultRunGit(args, cwd, env),
    });
    expect(state.unpushed).toEqual([{ branch: "aboard/7-abc", commits: 1 }]);
  });

  it("takes a worktree whose branch git can't name at all as unknown", async () => {
    const { root, worktree } = repo();
    const state = await taskCodeState({
      task,
      root,
      defaultBranch: "main",
      worktrees: [worktree],
      runGit: (args, cwd, env) =>
        args[0] === "worktree"
          ? Promise.resolve({ code: 0, stdout: `worktree ${root}\nHEAD 0\nbranch refs/heads/main\n`, stderr: "" })
          : args[0] === "rev-parse" && args.includes("HEAD") && cwd === worktree
            ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to read HEAD" })
            : defaultRunGit(args, cwd, env),
    });
    expect(state.unreadUnpushed).toEqual([`the branch checked out in ${worktree}`]);
    expect(codeStateRefusal(state, "engine")?.reason).toBe("unpushed");
  });

  it("says nothing is left when the checkout isn't there, or a worktree is gone", async () => {
    const gone = join(tmpdir(), "no-such-worktree-for-code-state");
    expect(
      await taskCodeState({ task, root: null, defaultBranch: null, runGit: defaultRunGit, worktrees: [gone] }),
    ).toEqual({ branch: null, unpushed: [], dirty: [] });
  });
});

describe("withOriginBranches", () => {
  it("offers each of the task's branches from origin, first, without repeating one the checkout has", () => {
    const branch = (name: string) => ({ name, sources: [], worktreePath: null, inactive: false });
    expect(
      withOriginBranches(["origin/main", "origin/aboard/7-b"], [branch("aboard/7-a"), branch("aboard/7-b")]),
    ).toEqual(["origin/aboard/7-a", "origin/main", "origin/aboard/7-b"]);
  });
});

describe("withMovedT3Branches", () => {
  it("lists the branches the task's links name, each on origin's refs, without a worktree from before", () => {
    const pr = {
      kind: "pr",
      ref: { number: 9 },
      snapshot: { headRef: "aboard/7-pr", state: "open", isCrossRepository: false },
      createdAt: "2026-11-01T00:00:00Z",
    };
    const ref = (name: string, isRemote: boolean) => ({
      name,
      isRemote,
      current: false,
      isDefault: false,
      worktreePath: null,
    });
    const options = withMovedT3Branches({ links: [pr as never], integrationBranch: null }, {
      refs: [ref("origin/main", true), ref("aboard/7-pr", false)],
    } as never);
    expect(options.refs.map((r) => r.name)).toEqual(["origin/aboard/7-pr", "origin/main", "aboard/7-pr"]);
    expect(options.taskBranches).toMatchObject([{ name: "aboard/7-pr", worktreePath: null }]);
  });
});
