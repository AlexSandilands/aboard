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

  it("retires the branches it goes on from, but not a further pull request's", async () => {
    const t = setup();
    const made = await forkBranch({
      runGit: defaultRunGit,
      root: t.repo.checkout,
      branches: ["feature", "gone", "other-pr"],
      never: ["main"],
      kept: ["feature", "other-pr"],
      machineName: "laptop",
    });
    expect(made).toMatchObject({ from: "feature", retired: ["feature", "gone"] });
  });

  it("starts from the furthest branch that goes on from it, but not another pull request's or one beside it", async () => {
    const t = setup();
    const start = (name: string, from: string) => {
      const path = t.worktree(name, from);
      const tip = t.commit(path, `${name}.txt`);
      git(path, "push", "--quiet", "origin", `${name}:${name}`);
      return tip;
    };
    const session = start("session", "origin/feature");
    const later = start("later", "origin/session");
    start("beside", "main");
    start("stacked-pr", "origin/later");
    const made = await forkBranch({
      runGit: defaultRunGit,
      root: t.repo.checkout,
      branches: ["feature", "session", "later", "beside", "stacked-pr"],
      never: ["main"],
      kept: ["feature", "stacked-pr"],
      machineName: "laptop",
    });
    expect(later).not.toBe(session);
    expect(made).toMatchObject({ name: "feature-laptop", from: "feature", base: later });
    expect(t.origin()["feature-laptop"]).toBe(later);
  });

  it("doesn't go on from a branch that is where a pull request merged, unless one is open from it", async () => {
    const t = setup();
    const path = t.worktree("next", "main");
    t.commit(path, "next.txt");
    git(path, "push", "--quiet", "origin", "next");
    const { feature } = t.origin();
    const input = {
      runGit: defaultRunGit,
      root: t.repo.checkout,
      branches: ["feature", "next"],
      never: ["main"],
      mergedHeads: [feature!],
      machineName: "laptop",
    };
    expect(await forkBranch(input)).toMatchObject({ from: "next", retired: ["feature", "next"] });
    expect(await forkBranch({ ...input, kept: ["feature"] })).toMatchObject({ from: "feature", base: feature });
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

  it("pushes work started from another task's branch to its own name, and a pull request's to the pull request's", async () => {
    const t = setup();
    const before = t.origin();
    const path = t.worktree("stacked", "origin/feature");
    const tip = t.commit(path, "stacked.txt");
    expect((await push(t, [path], { branches: ["stacked"] })).pushed).toMatchObject([{ branch: "stacked" }]);
    expect(t.origin()).toEqual({ ...before, stacked: tip });

    const fix = t.worktree("fix", "origin/feature");
    const fixed = t.commit(fix, "fix.txt");
    const out = await push(t, [fix], { branches: ["fix", "feature"] });
    expect(out).toMatchObject({ pushed: [{ branch: "feature" }], branches: ["feature"] });
    expect(t.origin().feature).toBe(fixed);
  });

  it("never commits a new file that may hold a secret, staged or not", async () => {
    const t = setup();
    const path = t.worktree("task", "main");
    writeFileSync(join(path, "work.txt"), "work\n");
    writeFileSync(join(path, ".env"), "TOKEN=1\n");
    git(path, "add", "-A");
    writeFileSync(join(path, "server.pem"), "key\n");
    git(path, "add", "--intent-to-add", "server.pem");
    const out = await push(t, [path]);
    expect(git(path, "show", "--name-only", "--format=", "HEAD")).toBe("work.txt");
    expect(git(t.repo.origin, "ls-tree", "-r", "--name-only", "task")).not.toMatch(/\.env|server\.pem/);
    expect(out.kept).toMatchObject([{ path, why: "uncommitted", detail: expect.stringMatching(/\.env.*server\.pem/) }]);
    expect(git(path, "status", "--porcelain").split("\n")).toEqual(["?? .env", "?? server.pem"]);
  });

  it("takes the whole worktree of a session that ran in a folder of it, once", async () => {
    const t = setup();
    const path = t.worktree("task", "main");
    for (const dir of ["web", "api"]) {
      mkdirSync(join(path, dir));
      writeFileSync(join(path, dir, "new.ts"), "x\n");
    }
    const out = await push(t, [join(path, "web"), path]);
    expect(out).toMatchObject({ pushed: [{ branch: "task", count: 1 }], kept: [] });
    expect(git(path, "show", "--name-only", "--format=", "HEAD").split("\n")).toEqual(["api/new.ts", "web/new.ts"]);
  });

  it("leaves the checkout and other repositories alone, and says what is uncommitted there", async () => {
    const t = setup();
    const before = t.origin();
    writeFileSync(join(t.repo.checkout, "mine.txt"), "mine\n");
    const other = setup();
    writeFileSync(join(other.repo.checkout, "theirs.txt"), "theirs\n");
    const out = await push(t, [t.repo.checkout, other.repo.checkout]);
    expect(out).toMatchObject({
      pushed: [],
      kept: [{ path: t.repo.checkout }, { path: other.repo.checkout, detail: "it isn't a worktree of the project" }],
    });
    expect(t.origin()).toEqual(before);
    expect(git(other.repo.checkout, "status", "--porcelain")).toBe("?? theirs.txt");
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
    expect(out).toEqual({
      pushed: [{ branch: "a", count: 1, commits: [{ sha: shaA, subject: "a.txt" }] }],
      kept: [],
      // Not b's, which is merged. Whether origin has the last is for the fork to see.
      branches: ["a", "gone"],
    });
  });

  it("names the branches in the task's order, not by what was pushed", async () => {
    const t = setup();
    const older = t.worktree("older", "main");
    const newer = t.worktree("newer", "main");
    t.commit(newer, "new.txt");
    git(newer, "push", "--quiet", "origin", "newer");
    writeFileSync(join(older, "stray.log"), "x\n");
    const out = await push(t, [older, newer], { branches: ["newer", "older"] });
    expect(out.pushed.map((p) => p.branch)).toEqual(["older"]);
    expect(out.branches).toEqual(["newer", "older"]);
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
      branches: ["feature"],
    });
    expect(git(path, "log", "-1", "--format=%s")).toBe("wip: leftovers");
  });

  it("tries again when the branch can't be fetched, and doesn't take that for one that moved on", async () => {
    const t = setup();
    const path = t.worktree("feature");
    const theirs = t.worktree("theirs", "origin/feature");
    t.commit(theirs, "theirs.txt");
    git(theirs, "push", "--quiet", "origin", "theirs:feature");
    const tip = t.origin().feature!;
    // The work goes on from what origin has, which this clone has no remote branch for yet.
    git(path, "merge", "--quiet", "--ff-only", tip);
    const last = t.commit(path, "mine.txt");
    let fails = 2;
    const flaky: RunGit = async (args, cwd) => {
      if (args[0] !== "fetch" || fails === 0) return defaultRunGit(args, cwd);
      fails -= 1;
      return { code: 128, stdout: "", stderr: "connection reset" };
    };
    expect((await push(t, [path], { runGit: flaky })).pushed).toMatchObject([{ branch: "feature", count: 1 }]);
    expect(t.origin().feature).toBe(last);

    t.commit(path, "more.txt");
    const down: RunGit = async (args, cwd) =>
      args[0] === "fetch" ? { code: 128, stdout: "", stderr: "connection reset" } : defaultRunGit(args, cwd);
    expect((await push(t, [path], { runGit: down })).kept).toEqual([
      { path, branch: "feature", why: "failed", detail: "connection reset" },
    ]);
  });

  it("knows a file that may hold a secret", () => {
    for (const name of [".env", "a/.env.local", "server.pem", "id_ed25519", ".npmrc", "gcp-credentials.json"]) {
      expect(`${name} ${looksSecret(name)}`).toBe(`${name} true`);
    }
    for (const name of [".env.example", "src/env.ts", "keys.ts", "secrets.md"])
      expect(`${name} ${looksSecret(name)}`).toBe(`${name} false`);
  });
});
