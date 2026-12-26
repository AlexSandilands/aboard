import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIVITY_READ_OPERATION, ACTIVITY_ROWS_MAX, ActivityReport, type ActivityCommit } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import type { UsageReport, UsageService } from "../../services/usage.ts";
import { defaultRunGit } from "../../integrations/backup/backup.ts";
import { activityReadOperation } from "./activityOperation.ts";
import { operationExec } from "./operations.ts";

let fixture: ReturnType<typeof createGitFixture>;
beforeEach(() => {
  fixture = createGitFixture();
});
afterEach(() => fixture.cleanup());

const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
};

const noUsage: Pick<UsageService, "report"> = { report: () => Promise.resolve([]) };

async function read(
  cwd: string,
  args: Partial<{
    since: string | null;
    branches: Record<string, string>;
    sessions: Array<{ harness: "claude-code"; sessionId: string; cwd: string; taskId: string }>;
  }> = {},
  usage = noUsage,
): Promise<ActivityReport> {
  const operation = activityReadOperation({ runGit: defaultRunGit, usage });
  const signal = new AbortController().signal;
  const raw = await operation.run({
    args: ACTIVITY_READ_OPERATION.args.parse({ since: null, ...args }),
    cwd,
    signal,
    update: () => {},
    exec: operationExec(cwd, signal, Date.now() + 60_000),
  });
  return ActivityReport.parse(raw);
}

const hashes = (commits: readonly ActivityCommit[]) => commits.map((c) => c.hash).sort();

/** What the fixture's own history counts as (its commits were made in its clone): left out of what a test expects. */
let fromFixture: Set<string>;
beforeEach(async () => {
  fromFixture = new Set(hashes((await read(fixture.checkout)).commits));
});
/** The commits a read counts beyond the fixture's own. */
const madeInTest = async (cwd: string, args: Parameters<typeof read>[1] = {}) =>
  (await read(cwd, args)).commits.filter((c) => !fromFixture.has(c.hash));

/** A second clone of the fixture's origin: somebody else's machine, or GitHub's side of a merge. */
function otherClone(): string {
  const dir = join(fixture.root, "other");
  mkdirSync(dir);
  git(dir, "clone", "--quiet", fixture.origin, ".");
  return dir;
}

describe("activity.read: commits", () => {
  it("starts no more git once it is stopped, whichever it was running", async () => {
    // Stopped as each of its git commands starts: the runner that closes then has its checkout to itself again.
    for (let stopAt = 1; stopAt <= 4; stopAt += 1) {
      const controller = new AbortController();
      let started = 0;
      const runGit: typeof defaultRunGit = (...args) => {
        started += 1;
        if (started === stopAt) controller.abort(new Error("stopped"));
        return defaultRunGit(...args);
      };
      const { signal } = controller;
      await expect(
        activityReadOperation({ runGit, usage: noUsage }).run({
          args: ACTIVITY_READ_OPERATION.args.parse({ since: null }),
          cwd: fixture.checkout,
          signal,
          update: () => {},
          exec: operationExec(fixture.checkout, signal, Date.now() + 60_000),
        }),
      ).rejects.toThrow("stopped");
      expect(started).toBe(stopAt);
    }
  });

  it("answers only once both ends of its git pipe have ended, when it is stopped in the middle of one", async () => {
    // Until they have, they hold the checkout: on Windows its folder can't be removed.
    const controller = new AbortController();
    const { signal } = controller;
    const pipe: ChildProcess[] = [];
    // Node announces a child before it starts, so what it runs is known a moment later.
    const onChild = (message: unknown) => {
      const child = (message as { process: ChildProcess }).process;
      queueMicrotask(() => {
        const args = child.spawnargs ?? [];
        if (args.includes("--no-walk=unsorted") || args.includes("patch-id")) pipe.push(child);
        if (args.includes("patch-id")) controller.abort(new Error("stopped"));
      });
    };
    subscribe("child_process", onChild);
    try {
      const reading = activityReadOperation({ runGit: defaultRunGit, usage: noUsage }).run({
        args: ACTIVITY_READ_OPERATION.args.parse({ since: null }),
        cwd: fixture.checkout,
        signal,
        update: () => {},
        exec: operationExec(fixture.checkout, signal, Date.now() + 60_000),
      });
      await expect(reading).rejects.toThrow("The operation was aborted");
    } finally {
      unsubscribe("child_process", onChild);
    }
    expect(pipe).toHaveLength(2);
    for (const child of pipe) expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });

  it("counts a commit made here, with its branch's task and patch id", async () => {
    const { checkout } = fixture;
    expect(fromFixture.size).toBeGreaterThan(0);
    git(checkout, "checkout", "--quiet", "-b", "task-7");
    const made = commit(checkout, "a.txt", "a\n", "Add a");
    const commits = await madeInTest(checkout, { branches: { "task-7": "task-id-7" } });
    expect(commits).toMatchObject([
      { hash: made, branch: "task-7", taskId: "task-id-7", subject: "Add a", replaces: null },
    ]);
    expect(commits[0]?.patchId).toMatch(/^[0-9a-f]{40}$/);
    expect(commits[0]?.patchId).not.toBe(made);
  });

  it("reads a branch named as one of Object's own keys as any other branch", async () => {
    const { checkout } = fixture;
    git(checkout, "checkout", "--quiet", "-b", "constructor");
    const made = commit(checkout, "a.txt", "a\n", "Add a");
    git(checkout, "checkout", "--quiet", "-b", "toString");
    const other = commit(checkout, "b.txt", "b\n", "Add b");
    const commits = await madeInTest(checkout, { branches: { toString: "task-id-8" } });
    expect(commits.map((c) => [c.hash, c.branch, c.taskId])).toEqual(
      expect.arrayContaining([
        [made, "constructor", null],
        [other, "toString", "task-id-8"],
      ]),
    );
    expect(commits).toHaveLength(2);
  });

  it("reads only what was made since the last read", async () => {
    const { checkout } = fixture;
    // The reflog keeps whole seconds: a read in the same second as the commit before would count it again.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const later = await read(checkout, { since: new Date().toISOString() });
    expect(later.commits).toEqual([]);
    const made = commit(checkout, "b.txt", "b\n", "Add b");
    expect(hashes((await read(checkout, { since: later.readTo })).commits)).toEqual([made]);
  });

  it("doesn't count a commit that came in by a pull, nor a squash merged on the host", async () => {
    const { checkout } = fixture;
    const other = otherClone();
    commit(other, "c.txt", "c\n", "Their change");
    // GitHub's squash merge: one new commit on main, made there, that the checkout only pulls.
    git(other, "checkout", "--quiet", "-b", "pr");
    commit(other, "d.txt", "d\n", "PR one");
    commit(other, "e.txt", "e\n", "PR two");
    git(other, "checkout", "--quiet", "main");
    git(other, "merge", "--quiet", "--squash", "pr");
    git(other, "commit", "--quiet", "-m", "Squash PR (#12)");
    git(other, "push", "--quiet", "origin", "main");
    git(checkout, "pull", "--quiet", "--ff-only", "origin", "main");
    expect(await madeInTest(checkout)).toEqual([]);
  });

  it("counts a rebased branch's commits once, by the commits made", async () => {
    const { checkout } = fixture;
    git(checkout, "checkout", "--quiet", "-b", "topic");
    const made = commit(checkout, "t.txt", "t\n", "Topic");
    git(checkout, "checkout", "--quiet", "main");
    const onMain = commit(checkout, "m.txt", "m\n", "Main moves");
    git(checkout, "checkout", "--quiet", "topic");
    git(checkout, "rebase", "--quiet", "main");
    const rebased = git(checkout, "rev-parse", "HEAD");
    expect(rebased).not.toBe(made);
    expect(hashes(await madeInTest(checkout))).toEqual([made, onMain].sort());
  });

  it("says which commit an amend replaced", async () => {
    const { checkout } = fixture;
    const first = commit(checkout, "f.txt", "f\n", "First try");
    writeFileSync(join(checkout, "f.txt"), "f, better\n");
    git(checkout, "commit", "--quiet", "-a", "--amend", "-m", "Second try");
    const amended = git(checkout, "rev-parse", "HEAD");
    const commits = await madeInTest(checkout);
    expect(commits.find((c) => c.hash === amended)?.replaces).toBe(first);
  });

  it("drops a squash merged here, whatever its message says", async () => {
    const { checkout } = fixture;
    git(checkout, "checkout", "--quiet", "-b", "work");
    const one = commit(checkout, "w1.txt", "1\n", "Work one");
    const two = commit(checkout, "w2.txt", "2\n", "Work two");
    git(checkout, "checkout", "--quiet", "main");
    git(checkout, "merge", "--quiet", "--squash", "work");
    git(checkout, "commit", "--quiet", "-m", "All the work");
    git(checkout, "checkout", "--quiet", "-b", "more");
    const three = commit(checkout, "w3.txt", "3\n", "More one");
    git(checkout, "checkout", "--quiet", "main");
    git(checkout, "merge", "--quiet", "--squash", "more");
    // git's own message for one.
    git(checkout, "commit", "--quiet", "--no-edit");
    expect(hashes(await madeInTest(checkout))).toEqual([one, two, three].sort());
  });

  it("drops a squash merged here of a branch that renamed a file", async () => {
    const { checkout } = fixture;
    // Renames followed, as git does by default, and a diff algorithm and context of the user's own: the guard pins its
    // own, as the plumbing it compares with reads none of them.
    git(checkout, "config", "diff.renames", "copies");
    git(checkout, "config", "diff.algorithm", "histogram");
    git(checkout, "config", "diff.context", "8");
    git(checkout, "config", "diff.interHunkContext", "10");
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    writeFileSync(join(checkout, "notes.txt"), lines.join("\n") + "\n");
    writeFileSync(join(checkout, "list.txt"), lines.join("\n") + "\n");
    git(checkout, "add", "notes.txt", "list.txt");
    git(checkout, "commit", "--quiet", "-m", "Notes");
    git(checkout, "checkout", "--quiet", "-b", "tidy");
    git(checkout, "mv", "notes.txt", "NOTES.md");
    git(checkout, "commit", "--quiet", "-m", "Rename the notes");
    const one = git(checkout, "rev-parse", "HEAD");
    const two = commit(checkout, "extra.txt", "x\n", "Add extra");
    // Edits in the middle of a file, a few lines apart: the hunks depend on the context.
    const edited = lines.map((line, i) => (i === 15 || i === 24 ? `${line} edited` : line));
    const three = commit(checkout, "list.txt", edited.join("\n") + "\n", "Edit the list");
    git(checkout, "checkout", "--quiet", "main");
    git(checkout, "merge", "--quiet", "--squash", "tidy");
    git(checkout, "commit", "--quiet", "-m", "Tidy up");
    const counted = hashes(await madeInTest(checkout));
    expect(counted).toEqual(expect.arrayContaining([one, two, three]));
    expect(counted).toHaveLength(4);
  });

  it("names no replaced commit for an amend after a pull or on a new branch", async () => {
    const { checkout } = fixture;
    const other = otherClone();
    const theirs = commit(other, "o.txt", "o\n", "Theirs");
    git(other, "push", "--quiet", "origin", "main");
    git(checkout, "pull", "--quiet", "--ff-only", "origin", "main");
    // An amend of the commit pulled in: not one made here.
    writeFileSync(join(checkout, "o.txt"), "o, mine\n");
    git(checkout, "commit", "--quiet", "-a", "--amend", "-m", "Theirs, amended");
    const afterPull = git(checkout, "rev-parse", "HEAD");
    // An amend on a branch just made from main: main's commit isn't this branch's to replace.
    git(checkout, "checkout", "--quiet", "-b", "side");
    writeFileSync(join(checkout, "o.txt"), "o, side\n");
    git(checkout, "commit", "--quiet", "-a", "--amend", "-m", "Side");
    const afterBranch = git(checkout, "rev-parse", "HEAD");
    const commits = await madeInTest(checkout);
    expect(theirs).not.toBe(afterPull);
    expect(commits.find((c) => c.hash === afterPull)?.replaces).toBeNull();
    expect(commits.find((c) => c.hash === afterBranch)?.replaces).toBeNull();
  });

  it("works in a repository with no remote", async () => {
    const dir = mkdtempSync(join(fixture.root, "plain-"));
    git(dir, "init", "--quiet", "-b", "main");
    const made = commit(dir, "x.txt", "x\n", "Start");
    const report = await read(dir);
    expect(report.commits).toMatchObject([{ hash: made, branch: "main", subject: "Start", replaces: null }]);
  });
});

describe("activity.read: usage", () => {
  it("answers the sessions and threads the machine read, under the task each was asked for", async () => {
    const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    const row = {
      sourceFile: "",
      day: "2026-12-17",
      model: "claude-opus-5-5",
      source: "transcript" as const,
      taskId: null,
      purpose: null,
      tokens,
      reportedCostUsd: null,
    };
    const sessionId = "0b5c6d2e-1111-4222-8333-944455556666";
    let asked: Parameters<UsageService["report"]>[0] | null = null;
    const usage: Pick<UsageService, "report"> = {
      report: (input) => {
        asked = input;
        const reports: UsageReport[] = [
          {
            key: { harness: "claude-code", sessionId },
            rows: [{ ...row, harness: "claude-code", sessionId }],
            behind: [],
          },
          {
            key: { harness: "t3", sessionId: "thread-1" },
            rows: [{ ...row, harness: "t3", sessionId: "thread-1", source: "t3_turn" }],
            behind: [{ harness: "t3", sessionId: "thread-1" }],
          },
        ];
        return Promise.resolve(reports);
      },
    };
    const since = "2026-12-17T00:00:00.000Z";
    const operation = activityReadOperation({ runGit: defaultRunGit, usage });
    const signal = new AbortController().signal;
    const raw = await operation.run({
      args: ACTIVITY_READ_OPERATION.args.parse({
        since,
        sessions: [{ harness: "claude-code", sessionId: sessionId.toUpperCase(), cwd: "/w", taskId: "t1" }],
        threads: [{ threadId: "thread-1", taskId: "t2" }],
      }),
      cwd: fixture.checkout,
      signal,
      update: () => {},
      exec: operationExec(fixture.checkout, signal, Date.now() + 60_000),
    });
    const report = ActivityReport.parse(raw);
    expect(asked).toMatchObject({ threads: ["thread-1"], since });
    expect(report.usage.map((u) => [u.taskId, u.harness, u.sessionId, u.rows.length])).toEqual([
      ["t1", "claude-code", sessionId, 1],
      ["t2", "t3", "thread-1", 1],
    ]);
    expect(report.usage[0]?.rows[0]).toMatchObject({ model: "claude-opus-5-5", tokens, purpose: null });
  });

  it("sends no more than Cortex takes: a session's newest rows, so the read isn't refused whole every time", async () => {
    const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    const sessionId = "0b5c6d2e-1111-4222-8333-944455556666";
    const day = (i: number) => new Date(Date.UTC(2000, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
    const rows = Array.from({ length: ACTIVITY_ROWS_MAX + 2 }, (_, i) => ({
      harness: "claude-code" as const,
      sessionId,
      sourceFile: `${i}.jsonl`,
      day: day(i),
      model: "claude-opus-5-5",
      source: "transcript" as const,
      taskId: null,
      purpose: null,
      tokens,
      reportedCostUsd: null,
    }));
    const usage: Pick<UsageService, "report"> = {
      report: () => Promise.resolve([{ key: { harness: "claude-code", sessionId }, rows, behind: [] }]),
    };
    const report = await read(
      fixture.checkout,
      { sessions: [{ harness: "claude-code", sessionId, cwd: "/w", taskId: "t1" }] },
      usage,
    );
    const sent = report.usage[0]!.rows;
    expect(sent).toHaveLength(ACTIVITY_ROWS_MAX);
    // The two oldest days went.
    expect(sent[0]!.day).toBe(day(2));
  });

  it("reads a plain folder's usage, with no commits, as a folder project has no repository", async () => {
    const folder = mkdtempSync(join(tmpdir(), "plain-activity-"));
    try {
      let asked = false;
      const usage: Pick<UsageService, "report"> = {
        report: () => {
          asked = true;
          return Promise.resolve([]);
        },
      };
      const report = await read(folder, {}, usage);
      expect(report.commits).toEqual([]);
      expect(asked).toBe(true);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
