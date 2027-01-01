import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { checkRunPushes, pushCheckNote, startPushCheck } from "./pushCheck.ts";

const BRANCH = "sail/1-run";

describe("the push check after a run", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  // The run's worktree, made from the user's checkout as Sail makes one; it shares the checkout's refs.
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

  it("finds nothing in a run that pushed only its own branch, though others pushed main and it merged that in", async () => {
    const opened = await start();
    const pushBranch = () => git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const mergeMain = () => git(wt, "merge", "--quiet", "--no-edit", "origin/main");
    commit(wt, "a.txt");
    pushBranch();
    // The user pushes main from the same clone, whose origin/main then has the commit before the run merges it in.
    commit(repo.checkout, "mine.txt");
    git(repo.checkout, "push", "--quiet", "origin", "main");
    mergeMain();
    pushBranch();
    // Someone else moves main on origin, and the run fetches it.
    const other = join(repo.root, "other");
    git(repo.root, "clone", "--quiet", repo.origin, other);
    commit(other, "theirs.txt");
    git(other, "push", "--quiet", "origin", "main");
    git(wt, "fetch", "--quiet", "origin");
    mergeMain();
    pushBranch();
    expect(await check(opened)).toEqual({ flagged: [], unknown: [] });
  });

  it("flags a push to the default branch, of the run's commits or those its branch already had, and names them", async () => {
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

    // The next run on the branch makes no commit of its own.
    const earlier = commit(wt, "pr.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", BRANCH);
    const next = await start();
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    expect((await check(next)).flagged).toEqual([
      { kind: "default_branch", branch: "main", from: pushed, to: earlier },
    ]);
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

  it("calls a clone with its reflog turned off unknown, never clean", async () => {
    git(repo.checkout, "config", "core.logAllRefUpdates", "false");
    const opened = await start();
    commit(wt, "a.txt");
    git(wt, "push", "--quiet", "--no-verify", "origin", "HEAD:main");
    const checked = await check(opened);
    expect(checked.flagged).toEqual([]);
    expect(checked.unknown).toEqual([expect.stringContaining("core.logAllRefUpdates")]);
  });
});
