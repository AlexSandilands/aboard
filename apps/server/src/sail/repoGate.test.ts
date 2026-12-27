import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit, type GitResult } from "../integrations/backup/backup.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createRepoGate, gateFetches, retryLockedGit } from "./repoGate.ts";

/** A promise to settle by hand. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("createRepoGate", () => {
  it("lets one holder of a repository in at a time, in the order they asked", async () => {
    const gate = createRepoGate();
    const log: string[] = [];
    const first = deferred();
    const second = deferred();
    const a = gate.run("C:\\Code\\repo", async () => {
      log.push("a in");
      await first.promise;
      log.push("a out");
    });
    // Another spelling of the same folder shares the gate.
    const b = gate.run("c:/code/repo/", async () => {
      log.push("b in");
      await second.promise;
      log.push("b out");
    });
    const c = gate.run("C:/Code/repo", async () => {
      log.push("c in");
      return 3;
    });
    await tick();
    expect(log).toEqual(["a in"]);
    first.resolve();
    await tick();
    expect(log).toEqual(["a in", "a out", "b in"]);
    second.resolve();
    await Promise.all([a, b]);
    expect(await c).toBe(3);
    expect(log).toEqual(["a in", "a out", "b in", "b out", "c in"]);
  });

  it("doesn't make other repositories wait", async () => {
    const gate = createRepoGate();
    const held = deferred();
    const a = gate.run("/repo/one", () => held.promise);
    expect(await gate.run("/repo/two", async () => "two")).toBe("two");
    held.resolve();
    await a;
  });

  it("releases the gate when a holder throws, and passes the error on", async () => {
    const gate = createRepoGate();
    const failing = gate.run("/repo", async () => {
      throw new Error("boom");
    });
    const next = gate.run("/repo", async () => "next");
    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("next");
  });
});

describe("the gate of a real repository", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  beforeEach(() => {
    repo = createGitFixture();
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  it("is one for a checkout, its folders and its worktrees, which share their refs", async () => {
    const worktree = join(repo.root, "tree");
    git(repo.checkout, "worktree", "add", "--quiet", "--detach", worktree);
    const inside = join(repo.checkout, "packages", "web");
    mkdirSync(inside, { recursive: true });

    const gate = createRepoGate();
    const held = deferred();
    const holder = gate.run(repo.checkout, () => held.promise);
    const entered: string[] = [];
    const waiting = [worktree, inside].map((folder) =>
      gate.run(folder, async () => {
        entered.push(folder);
      }),
    );
    // Another repository's isn't held.
    await gate.run(repo.origin, async () => {});
    await tick();
    expect(entered).toEqual([]);
    held.resolve();
    await Promise.all([holder, ...waiting]);
    expect(entered).toEqual([worktree, inside]);
  });

  it("isn't waited for by a user's fetch, which tries again while one of Sail's holds a ref", async () => {
    const lock = join(repo.checkout, ".git", "refs", "remotes", "origin", "main.lock");
    git(repo.origin, "update-ref", "refs/heads/main", "refs/heads/feature");
    writeFileSync(lock, "");
    const runGit = retryLockedGit(defaultRunGit, [20, 20]);
    // Never let go: what it says in the end is git's own refusal.
    const refused = await runGit(["fetch", "--quiet", "origin"], repo.checkout);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("cannot lock ref 'refs/remotes/origin/main'");

    let tries = 0;
    const freed = retryLockedGit(
      async (args, cwd, env) => {
        tries += 1;
        const result = await defaultRunGit(args, cwd, env);
        rmSync(lock, { force: true });
        return result;
      },
      [20, 20],
    );
    expect((await freed(["fetch", "--quiet", "origin"], repo.checkout)).code).toBe(0);
    expect(tries).toBe(2);
    expect(git(repo.checkout, "rev-parse", "origin/main")).toBe(git(repo.origin, "rev-parse", "feature"));
  });

  it("makes a new worktree once the lock on its branch is gone", async () => {
    const heads = join(repo.checkout, ".git", "refs", "heads", "sail");
    mkdirSync(heads, { recursive: true });
    const lock = join(heads, "7-abc.lock");
    writeFileSync(lock, "");
    let tries = 0;
    const runGit = retryLockedGit(
      async (args, cwd, env) => {
        tries += 1;
        const result = await defaultRunGit(args, cwd, env);
        rmSync(lock, { force: true });
        return result;
      },
      [20, 20],
    );
    const path = join(repo.root, "worktree");
    const added = await runGit(["worktree", "add", "--no-track", "-b", "sail/7-abc", path, "main"], repo.checkout);
    expect(added.code).toBe(0);
    expect(tries).toBe(2);
    expect(git(path, "branch", "--show-current")).toBe("sail/7-abc");
  });
});

describe("retryLockedGit", () => {
  it("tries again for a locked ref only, and only a fetch or a new worktree", async () => {
    const calls: string[] = [];
    const answering = (stderr: string) =>
      retryLockedGit(
        async (args) => {
          calls.push(args[0]!);
          return { code: 1, stdout: "", stderr };
        },
        [0, 0],
      );
    await answering("fatal: could not read from remote repository")(["fetch", "origin"], "/repo");
    expect(calls).toEqual(["fetch"]);
    const moved = `error: cannot lock ref 'refs/remotes/origin/x': is at ${"a".repeat(40)} but expected ${"b".repeat(40)}`;
    await answering(moved)(["push"], "/repo");
    await answering(moved)(["worktree", "remove", "/wt"], "/repo");
    expect(calls).toEqual(["fetch", "push", "worktree"]);
    calls.length = 0;
    await answering(moved)(["fetch"], "/repo");
    await answering(moved)(["worktree", "add", "/wt"], "/repo");
    expect(calls).toEqual(["fetch", "fetch", "fetch", "worktree", "worktree", "worktree"]);
    calls.length = 0;
    // A branch in the way stays there, whatever git calls it.
    await answering("fatal: cannot lock ref 'refs/heads/x': 'refs/heads/x/y' exists; cannot create 'refs/heads/x'")(
      ["worktree", "add", "/wt"],
      "/repo",
    );
    expect(calls).toEqual(["worktree"]);
  });
});

describe("gateFetches", () => {
  it("queues fetches in one folder and lets other git commands through", async () => {
    const gate = createRepoGate();
    const held = deferred();
    const calls: string[] = [];
    const ok: GitResult = { code: 0, stdout: "", stderr: "" };
    const runGit = gateFetches(async (args) => {
      calls.push(args.join(" "));
      return ok;
    }, gate);
    const holder = gate.run("/repo", () => held.promise);
    const fetch = runGit(["fetch", "--quiet", "origin"], "/repo");
    await runGit(["rev-parse", "HEAD"], "/repo");
    await tick();
    expect(calls).toEqual(["rev-parse HEAD"]);
    held.resolve();
    await holder;
    await fetch;
    expect(calls).toEqual(["rev-parse HEAD", "fetch --quiet origin"]);
  });
});
