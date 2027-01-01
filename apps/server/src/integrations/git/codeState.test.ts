import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../backup/backup.ts";
import { codeStateRefusal, taskCodeState } from "./codeState.ts";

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
  it("lets a task go only with its work committed and pushed, from its worktree or the project's own checkout", async () => {
    const { root, worktree } = repo();
    const branch = "aboard/7-abc";
    const pr = {
      kind: "pr",
      ref: { number: 9 },
      snapshot: { headRef: branch, state: "open", isCrossRepository: false },
      createdAt: "2026-11-01T00:00:00Z",
    };
    const read = async () => {
      const state = await taskCodeState({
        task: { links: [pr as never], integrationBranch: null },
        root,
        defaultBranch: "main",
        runGit: defaultRunGit,
        // A thread once worked in the project's own checkout too, here under two spellings.
        worktrees: [worktree, root, `${root}${sep}`],
      });
      // As the system spells them: git's own listing has forward slashes on Windows.
      const dirty = state.dirty.map((d) => ({ ...d, path: realpathSync.native(d.path) }));
      return { state: { ...state, dirty }, refusal: codeStateRefusal(state, "engine") };
    };
    const at = { root: realpathSync.native(root), worktree: realpathSync.native(worktree) };
    // The checkout is on main, with changes that aren't the task's.
    writeFileSync(join(root, "unrelated.txt"), "not the task's\n");
    // Branched and never pushed: nothing is left behind, and origin has no branch to carry on from either.
    expect(await read()).toEqual({ state: { branch: null, unpushed: [], dirty: [] }, refusal: null });

    writeFileSync(join(worktree, "a.txt"), "a\n");
    writeFileSync(join(worktree, "README.md"), "changed\n");
    const dirty = await read();
    expect(dirty.state).toEqual({ branch: null, unpushed: [], dirty: [{ path: at.worktree, branch, files: 2 }] });
    expect(dirty.refusal).toMatchObject({
      reason: "dirty",
      headline: "engine has uncommitted changes on aboard/7-abc.",
    });

    git(worktree, "add", ".");
    git(worktree, "commit", "-q", "-m", "work");
    const unpushed = await read();
    expect(unpushed.state).toEqual({ branch: null, unpushed: [{ branch, commits: 1 }], dirty: [] });
    expect(unpushed.refusal).toEqual({
      reason: "unpushed",
      headline: "1 commit on engine isn't pushed.",
      detail: "Push aboard/7-abc there first, then start again.",
    });

    git(worktree, "push", "-q", "origin", branch);
    expect(await read()).toEqual({ state: { branch, unpushed: [], dirty: [] }, refusal: null });

    // With the task's branch checked out in the project's own checkout, what is changed there is the task's.
    git(root, "worktree", "remove", "--force", worktree);
    git(root, "checkout", "-q", branch);
    const own = await read();
    expect(own.state.dirty).toEqual([{ path: at.root, branch, files: 1 }]);
    expect(own.refusal?.reason).toBe("dirty");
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
});
