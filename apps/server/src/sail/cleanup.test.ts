import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import { createFolderLooks } from "../fleet/runner/folderLooks.ts";
import { createTurns } from "../fleet/runner/folderReads.ts";
import { silentFolders } from "../test/silentFolders.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { createTestHarness } from "../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createWorktreeCleanup } from "./cleanup.ts";
import { createWorktree } from "./worktrees.ts";

const DAY = 24 * 60 * 60_000;
const plan = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

// Real git processes are slow on a loaded Windows machine.
describe("Sail worktree cleanup", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  // The first fixture in a file builds the template repositories, a dozen git processes.
  beforeEach(() => {
    repo = createGitFixture();
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  async function setup(looks = createFolderLooks({ turn: createTurns() })) {
    const h = createTestHarness({ role: "runner" });
    const s = h.services;
    const project = s.projects.create({ title: "App", workspaceRoot: repo.checkout });
    const warnings: string[] = [];
    /** Every folder the clean-up started git in. */
    const gitIn: string[] = [];
    let clock = Date.now();
    const cleanup = createWorktreeCleanup({
      services: () => s,
      now: () => clock,
      looks,
      runGit: (args, cwd, ...rest) => {
        gitIn.push(cwd);
        return defaultRunGit(args, cwd, ...rest);
      },
      log: {
        warn: (m: string) => {
          warnings.push(m);
        },
      },
    });
    /** A finished headless run on a new task, with its worktree. */
    const finishedRun = async (
      title: string,
      opts: {
        runner?: string;
        pr?: boolean;
        status?: "succeeded" | "skipped";
        /** Another run of the same automation on the task, going while this one does: begun before it, or after. */
        alongside?: "before" | "after";
        /** Leave the run going. */
        running?: boolean;
      } = {},
    ) => {
      const task = s.tasks.create({
        projectId: project.id,
        title,
        plan,
        ...(opts.pr ? { links: [{ value: `https://github.com/acme/app/pull/${title.length}` }] } : {}),
      });
      const other = async () => {
        const run = s.sail.record({
          automation: "test",
          candidate: { dedupeKey: `${title}:other`, summary: "other", taskId: task.id },
          dryRun: false,
        })!;
        s.sail.start(run.id);
        // Apart from this one's start by the clock, so which began first is plain.
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      if (opts.alongside === "before") await other();
      const run = s.sail.record({
        automation: "test",
        candidate: { dedupeKey: title, summary: title, taskId: task.id },
        dryRun: false,
      })!;
      s.sail.start(run.id);
      if (opts.alongside === "after") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await other();
      }
      const wt = await createWorktree(defaultRunGit, {
        repo: repo.checkout,
        root: repo.worktrees,
        taskNumber: task.number,
        runId: run.id,
      });
      s.sail.update(run.id, { runner: opts.runner ?? "headless", worktreePath: wt.path });
      if (!opts.running) s.sail.finish(run.id, opts.status ? { status: opts.status } : {});
      return { task, path: wt.path };
    };
    return { s, project, cleanup, warnings, gitIn, finishedRun, advance: (ms: number) => (clock += ms) };
  }

  it("removes at once the empty worktree of a run that went alongside another on its task, or was skipped", async () => {
    const { cleanup, finishedRun } = await setup();
    const lone = await finishedRun("lone");
    const duplicate = await finishedRun("duplicate", { alongside: "before" });
    // The first of the two did the work: its worktree stays for its session.
    const first = await finishedRun("first", { alongside: "after" });
    const skipped = await finishedRun("skipped", { status: "skipped" });
    const dirty = await finishedRun("dirty", { status: "skipped" });
    writeFileSync(join(dirty.path, "wip.txt"), "unsaved\n");

    await cleanup.sweep();
    expect(existsSync(lone.path)).toBe(true);
    expect(existsSync(duplicate.path)).toBe(false);
    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(skipped.path)).toBe(false);
    // Uncommitted work is never removed, whatever the run.
    expect(existsSync(dirty.path)).toBe(true);
  });

  it("keeps recent worktrees, then removes clean ones after the retention and keeps dirty ones", async () => {
    const { cleanup, warnings, finishedRun, advance } = await setup();
    const clean = await finishedRun("clean");
    const dirty = await finishedRun("dirty");
    writeFileSync(join(dirty.path, "wip.txt"), "unsaved\n");

    await cleanup.sweep();
    expect(existsSync(clean.path)).toBe(true);

    advance(8 * DAY);
    await cleanup.sweep();
    await cleanup.sweep();
    expect(existsSync(clean.path)).toBe(false);
    expect(existsSync(dirty.path)).toBe(true);
    // Logged once, not on every sweep.
    expect(warnings).toEqual([`[sail] kept the worktree ${dirty.path}: it has uncommitted changes`]);
  });

  it("starts no git in a checkout that doesn't answer, and cleans up there once it does", async () => {
    const drive = silentFolders(repo.checkout);
    const { cleanup, finishedRun, advance, gitIn } = await setup(
      createFolderLooks({ files: drive.files, turn: createTurns() }),
    );
    const gone = await finishedRun("gone");
    const branch = `sail/${basename(gone.path)}`;
    const there = () => git(repo.checkout, "branch", "--list", branch).trim() !== "";
    rmSync(gone.path, { recursive: true, force: true });
    advance(8 * DAY);
    await cleanup.sweep();
    expect(gitIn).toEqual([]);
    expect(there()).toBe(true);
    await drive.release();
    await cleanup.sweep();
    expect(there()).toBe(false);
  });

  it("keeps a worktree whose checkout doesn't answer, as git would start there, and removes it once it does", async () => {
    // As git writes it in the worktree too, with Windows' long names.
    const drive = silentFolders(repo.checkout, realpathSync.native(repo.checkout));
    const { cleanup, finishedRun, advance, gitIn } = await setup(
      createFolderLooks({ files: drive.files, turn: createTurns() }),
    );
    const [due, skipped] = [await finishedRun("due"), await finishedRun("skipped", { status: "skipped" })];
    advance(8 * DAY);
    await cleanup.sweep();
    expect(gitIn).toEqual([]);
    expect([existsSync(due.path), existsSync(skipped.path)]).toEqual([true, true]);
    await drive.release();
    await cleanup.sweep();
    expect([existsSync(due.path), existsSync(skipped.path)]).toEqual([false, false]);
  });

  it("leaves worktrees it didn't make alone", async () => {
    const { cleanup, finishedRun, advance } = await setup();
    const t3 = await finishedRun("t3", { runner: "t3" });
    advance(30 * DAY);
    await cleanup.sweep();
    expect(existsSync(t3.path)).toBe(true);
  });

  /** Commits a file in the worktree, pushed nowhere, and returns the new tip. */
  const commit = (path: string, file: string) => {
    writeFileSync(join(path, file), `${file}\n`);
    git(path, "add", file);
    git(path, "commit", "--quiet", "-m", file);
    return git(path, "rev-parse", "HEAD").trim();
  };
  const branchOf = (path: string) => `sail/${basename(path)}`;
  const hasBranch = (branch: string) => git(repo.checkout, "branch", "--list", branch).trim() !== "";

  it("removes a worktree and a leftover branch from before Sail had its name", async () => {
    const { cleanup, finishedRun, advance } = await setup();
    const [whole, gone] = [await finishedRun("whole"), await finishedRun("gone")];
    const oldBranch = (path: string) => `autopilot/${basename(path)}`;
    for (const run of [whole, gone]) git(run.path, "branch", "--quiet", "-m", branchOf(run.path), oldBranch(run.path));
    rmSync(gone.path, { recursive: true, force: true });

    advance(8 * DAY);
    await cleanup.sweep();
    expect(existsSync(whole.path)).toBe(false);
    expect(hasBranch(oldBranch(whole.path))).toBe(false);
    expect(hasBranch(oldBranch(gone.path))).toBe(false);
  });

  it("leaves a merged PR's worktree to Cortex until the retention: a runner keeps no tasks to see the merge in", async () => {
    const { s, project, cleanup, advance } = await setup();
    // As runnerWork adopts the run Cortex sent with its task: no task here (ADR 0042).
    const sent = s.sail.record({
      automation: "test",
      candidate: { dedupeKey: "sent", summary: "sent" },
      dryRun: false,
    })!;
    const run = s.sail.adopt({ ...sent, taskId: null }, project.id);
    const wt = await createWorktree(defaultRunGit, {
      repo: repo.checkout,
      root: repo.worktrees,
      taskNumber: 1,
      runId: run.id,
    });
    s.sail.update(run.id, { runner: "headless", worktreePath: wt.path });
    s.sail.settle(run.id, "succeeded", {});
    commit(wt.path, "work.txt");

    await cleanup.sweep();
    expect(existsSync(wt.path)).toBe(true);
    advance(8 * DAY);
    await cleanup.sweep();
    expect(existsSync(wt.path)).toBe(false);
  });

  it("leaves other branches and the branches of runs that aren't due alone", async () => {
    const { cleanup, finishedRun } = await setup();
    // Finished, but its PR is open and it is within the retention.
    const open = await finishedRun("open", { pr: true });
    commit(open.path, "work.txt");
    rmSync(open.path, { recursive: true, force: true });
    // Still going.
    const going = await finishedRun("going", { pr: true, running: true });
    const tip = commit(going.path, "work.txt");
    rmSync(going.path, { recursive: true, force: true });
    // Not Sail's branch.
    git(repo.checkout, "branch", "mine", tip);

    await cleanup.sweep();
    expect(hasBranch(branchOf(open.path))).toBe(true);
    expect(hasBranch(branchOf(going.path))).toBe(true);
    expect(hasBranch("mine")).toBe(true);
    expect(hasBranch("feature")).toBe(true);
    // The stale entry is pruned all the same: the folder is gone either way.
    expect(git(repo.checkout, "worktree", "list", "--porcelain")).not.toContain(basename(open.path));
  });

  it("deletes a pushed leftover branch past the retention, and keeps one with unpushed commits", async () => {
    const { cleanup, finishedRun, advance } = await setup();
    const pushed = await finishedRun("pushed");
    commit(pushed.path, "work.txt");
    git(pushed.path, "push", "--quiet", "origin", branchOf(pushed.path));
    const unpushed = await finishedRun("unpushed");
    commit(unpushed.path, "other.txt");
    rmSync(pushed.path, { recursive: true, force: true });
    rmSync(unpushed.path, { recursive: true, force: true });

    await cleanup.sweep();
    expect(hasBranch(branchOf(pushed.path))).toBe(true);

    advance(8 * DAY);
    await cleanup.sweep();
    // Nothing of its own is lost: its commits are on origin.
    expect(hasBranch(branchOf(pushed.path))).toBe(false);
    expect(hasBranch(branchOf(unpushed.path))).toBe(true);
  });
});
