import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { checkRunPushes, pushCheckNote, startPushCheck } from "./pushCheck.ts";

const BRANCH = "autopilot/1-run";

describe("the push check after a run", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  // The run's worktree, made from the user's checkout as Autopilot makes one; it shares the checkout's refs.
  let wt: string;
  beforeEach(() => {
    repo = createGitFixture();
    wt = join(repo.root, "wt");
    git(repo.checkout, "worktree", "add", "--quiet", "--no-track", "-b", BRANCH, wt, "origin/main");
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  const commit = (cwd: string, file: string, text = `${file}\n`) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "--quiet", "-m", `edit ${file}`);
    return git(cwd, "rev-parse", "HEAD");
  };
  const start = () => startPushCheck(defaultRunGit, wt, { defaultBranch: "main", branch: BRANCH });
  const check = (opened: Awaited<ReturnType<typeof start>>) => checkRunPushes(defaultRunGit, wt, opened);

  it("finds nothing in a run that pushed only its own branch, the first time and after", async () => {
    const opened = await start();
    commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    commit(wt, "b.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("flags a push to the default branch, naming its commits", async () => {
    const before = git(wt, "rev-parse", "origin/main");
    const opened = await start();
    const pushed = commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    const checked = await check(opened);
    expect(checked).toEqual({
      flagged: [{ kind: "default_branch", branch: "main", from: before, to: pushed }],
      unknown: [],
    });
    const note = pushCheckNote(checked.flagged);
    expect(note).toContain(`origin/main ${before.slice(0, 7)} → ${pushed.slice(0, 7)}`);
    expect(note).toContain("Nothing was reverted");
  });

  it("flags a run on an existing branch that pushed that branch's commits to the default branch", async () => {
    const pr = commit(wt, "pr.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const before = git(wt, "rev-parse", "origin/main");
    const opened = await start();
    // No commit of the run's own: it pushes what the branch already had.
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    expect((await check(opened)).flagged).toEqual([{ kind: "default_branch", branch: "main", from: before, to: pr }]);
  });

  it("flags a force-push of the run's branch", async () => {
    const first = commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const opened = await start();
    git(wt, "commit", "--quiet", "--amend", "-m", "rewritten");
    const rewritten = git(wt, "rev-parse", "HEAD");
    git(wt, "push", "--quiet", "--no-verify", "--force", "origin", BRANCH);
    expect((await check(opened)).flagged).toEqual([{ kind: "rewrite", branch: BRANCH, from: first, to: rewritten }]);
  });

  it("flags a run that reset its branch to the default branch and force-pushed it", async () => {
    const first = commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const opened = await start();
    git(wt, "reset", "--quiet", "--hard", "origin/main");
    git(wt, "push", "--quiet", "--no-verify", "--force", "origin", BRANCH);
    const main = git(wt, "rev-parse", "origin/main");
    expect((await check(opened)).flagged).toEqual([{ kind: "rewrite", branch: BRANCH, from: first, to: main }]);
  });

  it("doesn't flag merging the default branch into the run's branch", async () => {
    commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const opened = await start();
    // Someone else moves main on origin; the run fetches it, merges it in and pushes.
    const other = join(repo.root, "other");
    git(repo.root, "clone", "--quiet", repo.origin, other);
    commit(other, "theirs.txt");
    git(other, "push", "--quiet", "origin", "main");
    git(wt, "fetch", "--quiet", "origin");
    git(wt, "merge", "--quiet", "--no-edit", "origin/main");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("doesn't count a push the user made from the same clone of a commit the run doesn't have", async () => {
    const opened = await start();
    commit(repo.checkout, "mine.txt");
    git(repo.checkout, "push", "--quiet", "origin", "main");
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("doesn't count the user's push of main from the same clone that the run then merges in", async () => {
    const opened = await start();
    commit(wt, "a.txt");
    commit(repo.checkout, "mine.txt");
    git(repo.checkout, "push", "--quiet", "origin", "main");
    // The clone's origin/main already has the user's commit; the run merges it in and pushes its branch.
    git(wt, "merge", "--quiet", "--no-edit", "origin/main");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("doesn't count the user's push of main that the run then pulls in with a rebase", async () => {
    const opened = await start();
    commit(wt, "a.txt");
    commit(repo.checkout, "mine.txt");
    git(repo.checkout, "push", "--quiet", "origin", "main");
    git(wt, "pull", "--quiet", "--rebase", "origin", "main");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("doesn't count the user's push of main that the run then rebases onto with no commits of its own", async () => {
    const opened = await start();
    commit(repo.checkout, "mine.txt");
    git(repo.checkout, "push", "--quiet", "origin", "main");
    git(wt, "rebase", "--quiet", "origin/main");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("says pushes to the default branch weren't checked when it isn't known", async () => {
    const opened = await startPushCheck(defaultRunGit, wt, { defaultBranch: null, branch: BRANCH });
    const checked = await checkRunPushes(defaultRunGit, wt, opened);
    expect(checked.unknown).toEqual([expect.stringContaining("default branch isn't known")]);
  });

  it("doesn't count a push to the default branch just before the run, even in the same second", async () => {
    commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    const opened = await start();
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("calls a clone with its reflog turned off unknown, never clean", async () => {
    git(repo.checkout, "config", "core.logAllRefUpdates", "false");
    const opened = await start();
    commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    const checked = await check(opened);
    expect(checked.flagged).toEqual([]);
    expect(checked.unknown).toEqual([expect.stringContaining("core.logAllRefUpdates")]);
  });

  it("calls an expired reflog unknown", async () => {
    const opened = await start();
    git(wt, "reflog", "expire", "--expire=now", "--all");
    const checked = await check(opened);
    expect(checked.flagged).toEqual([]);
    expect(checked.unknown).toEqual([expect.stringContaining("origin/main has no reflog")]);
  });
});
