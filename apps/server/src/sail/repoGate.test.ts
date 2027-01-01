import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createRepoGate } from "./repoGate.ts";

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
});
