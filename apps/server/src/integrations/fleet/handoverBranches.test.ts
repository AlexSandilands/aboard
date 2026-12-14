import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { defaultRunGit, type RunGit } from "../backup.ts";
import { branchSlug, forkBranch } from "./handoverFork.ts";
import { looksSecret, pushLeftovers } from "./leftovers.ts";

// What a reassign does to origin's branches (docs/features/fleet.md#handover-branches), on real git: a fork makes a
// branch and moves none, leftover work only adds to its own.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup() {
  const repo = createGitFixture();
  cleanups.push(() => repo.cleanup());
  const commit = (cwd: string, file: string, message = file) => {
    writeFileSync(join(cwd, file), `${message}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "--quiet", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const worktree = (branch: string, ...from: string[]) => {
    const path = join(repo.root, `wt-${branch.replaceAll("/", "-")}`);
    git(repo.checkout, "worktree", "add", "--quiet", path, ...(from.length > 0 ? ["-b", branch, ...from] : [branch]));
    return path;
  };
  const origin = () =>
    Object.fromEntries(
      git(repo.origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
        .split("\n")
        .map((line) => line.split(" ") as [string, string]),
    );
  return { repo, commit, worktree, origin };
}

describe("forking a fresh branch", () => {
  const fork = (root: string, branches: string[], machineName = "Alex's Laptop", runGit: RunGit = defaultRunGit) =>
    forkBranch({ runGit, root, branches, never: ["main"], machineName });

  it("makes a new name each time from what is on origin, and moves no branch that is there", async () => {
    const t = setup();
    const before = t.origin();
    // This clone is behind and has a commit nobody pushed: neither counts.
    t.commit(t.worktree("feature"), "local.txt");
    expect(await fork(t.repo.checkout, ["never-pushed", "feature"])).toEqual({
      name: "feature-alexs-laptop",
      from: "feature",
      base: before.feature,
      retired: ["never-pushed", "feature"],
    });
    expect((await fork(t.repo.checkout, ["feature"])).name).toBe("feature-alexs-laptop-2");
    expect(t.origin()).toEqual({
      ...before,
      "feature-alexs-laptop": before.feature,
      "feature-alexs-laptop-2": before.feature,
    });
  });

  it("has no name to give when nothing was pushed, or only the default branch is left", async () => {
    const t = setup();
    expect(await fork(t.repo.checkout, ["gone"])).toEqual({ name: null, from: null, base: null, retired: ["gone"] });
    expect(await fork(t.repo.checkout, ["main"])).toMatchObject({ name: null, retired: [] });
  });

  it("refuses when origin can't be read", async () => {
    const t = setup();
    const offline: RunGit = async (args, cwd) =>
      args[0] === "ls-remote" ? { code: 128, stdout: "", stderr: "no route to host" } : defaultRunGit(args, cwd);
    await expect(fork(t.repo.checkout, ["feature"], "laptop", offline)).rejects.toThrow(
      "laptop couldn't read origin's branches: no route to host",
    );
  });

  it("names a branch after any machine", () => {
    expect(branchSlug("Büro / PC #2")).toBe("b-ro-pc-2");
    expect(branchSlug("電腦")).toBe("machine");
  });
});

describe("pushing leftover work", () => {
  const push = (
    t: ReturnType<typeof setup>,
    worktrees: string[],
    over: Partial<Parameters<typeof pushLeftovers>[0]> = {},
  ) =>
    pushLeftovers({
      runGit: defaultRunGit,
      worktrees,
      root: t.repo.checkout,
      branches: [],
      never: ["main"],
      mergedHeads: [],
      commitMessage: "wip: leftovers",
      sleep: async () => {},
      ...over,
    });

  it("never pushes to the default branch, or to the epic's branch a worktree was started from", async () => {
    const t = setup();
    const before = t.origin();
    git(t.repo.checkout, "checkout", "--quiet", "--detach");
    const main = t.worktree("main");
    t.commit(main, "on-main.txt");
    // `git worktree add -b task origin/feature` tracks feature, the epic's branch here.
    const task = t.worktree("task", "origin/feature");
    const tip = t.commit(task, "task.txt");
    const out = await push(t, [main, task], { never: ["main", "feature"] });
    expect(out.pushed).toEqual([{ branch: "task", count: 1, commits: [{ sha: tip, subject: "task.txt" }] }]);
    expect(out.kept).toMatchObject([{ path: main, why: "failed" }]);
    expect(t.origin()).toEqual({ ...before, task: tip });
  });

  it("leaves a merge it was in the middle of, and says where", async () => {
    const t = setup();
    const path = t.worktree("clash", "main");
    t.commit(path, "feature.txt", "mine");
    expect(() => git(path, "merge", "origin/feature")).toThrow("Command failed");
    const out = await push(t, [path]);
    expect(out.kept).toEqual([
      { path, branch: "clash", why: "uncommitted", detail: "it was in the middle of a merge" },
    ]);
    expect(git(path, "ls-files", "--unmerged")).not.toBe("");
  });

  it("pushes a branch no worktree has from the checkout, and nothing a merged PR already had", async () => {
    const t = setup();
    const a = t.worktree("a", "main");
    const shaA = t.commit(a, "a.txt");
    const b = t.worktree("b", "main");
    const shaB = t.commit(b, "b.txt");
    for (const path of [a, b]) git(t.repo.checkout, "worktree", "remove", path);
    const out = await push(t, [], { branches: ["a", "b", "gone"], mergedHeads: [shaB] });
    expect(out).toEqual({ pushed: [{ branch: "a", count: 1, commits: [{ sha: shaA, subject: "a.txt" }] }], kept: [] });
  });

  it("gives up on an origin that keeps refusing, with the work still there", async () => {
    const t = setup();
    const path = t.worktree("feature");
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "src", "new.ts"), "x\n");
    let tries = 0;
    const refusing: RunGit = async (args, cwd) => {
      if (args[0] !== "push") return defaultRunGit(args, cwd);
      tries += 1;
      return { code: 1, stdout: "", stderr: "remote: protected branch" };
    };
    const out = await push(t, [path], { runGit: refusing });
    expect(tries).toBe(3);
    expect(out).toEqual({
      pushed: [],
      kept: [{ path, branch: "feature", why: "failed", detail: "remote: protected branch" }],
    });
    expect(git(path, "log", "-1", "--format=%s")).toBe("wip: leftovers");
  });

  it("knows a file that may hold a secret", () => {
    for (const name of [".env", "a/.env.local", "server.pem", "id_ed25519", ".npmrc", "gcp-credentials.json"]) {
      expect(`${name} ${looksSecret(name)}`).toBe(`${name} true`);
    }
    for (const name of [".env.example", "src/env.ts", "keys.ts", "secrets.md"])
      expect(`${name} ${looksSecret(name)}`).toBe(`${name} false`);
  });
});
