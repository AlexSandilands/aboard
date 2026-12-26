import { spawn, type ChildProcess } from "node:child_process";
import {
  ACTIVITY_COMMITS_MAX,
  ACTIVITY_LINKS_MAX,
  ACTIVITY_READ_OPERATION,
  ACTIVITY_ROWS_MAX,
  SQUASH_SUBJECT,
  type ActivityCommit,
  type ActivityReport,
  type ActivityUsage,
  type UsageHarness,
} from "@repo/contracts";
import type { UsageService } from "../../services/usage.ts";
import { defaultBranchOf } from "../../sail/worktrees.ts";
import { isPlainFolder } from "../../services/projects.ts";
import { stoppableGit, type RunGit } from "../../integrations/backup/backup.ts";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { endChild } from "../../integrations/processTree.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// `activity.read` (docs/features/stats.md#commits): what was made in this machine's checkout of a project and what its
// agents used, for a board that has neither the folder nor the session files. A commit counts only where a local
// branch's reflog says it was made here (a commit, an amend, a cherry-pick), so what a pull, a fetch or a merge brought
// in never counts, and no remote is needed. Usage is the runner's own reading of the sessions the board names.

/** Reflog entries that mean a commit was made here; anything else (a pull, a merge, a rebase, a reset) isn't one. */
const MADE_HERE = /^(commit|commit \(amend\)|commit \(initial\)|cherry-pick): /;

/**
 * The diff options both sides of the squash guard pin, so a commit's patch and a branch's combined diff are made the
 * same way whatever the user's config says: porcelain `git log -p` follows `diff.renames`, `diff.algorithm`,
 * `diff.noprefix`, `diff.context`, `diff.interHunkContext` and `diff.relative`, and plumbing `git diff-tree` doesn't.
 * Pinned, a commit also has the same patch id on every machine, whatever each one's config.
 */
const SAME_DIFF = [
  "-U3",
  "--inter-hunk-context=0",
  "--no-relative",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--diff-algorithm=myers",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** The most branches a squash is compared with: the ones most recently committed on. */
const SQUASH_BRANCHES_MAX = 300;

/** How much of a commit's subject goes to the board. */
const SUBJECT_MAX = 500;

interface ReflogEntry {
  hash: string;
  /** Seconds since the epoch, when the ref moved. */
  at: number;
  /** The reflog's own subject: "commit: …", "pull: Fast-forward". */
  action: string;
  authoredAt: string;
  subject: string;
}

/**
 * Runs `first`, piping its output into `second`, and answers `second`'s output. Killed when `signal` aborts. Settles
 * only once both have ended, killed or not: until then they hold `cwd`, which Windows won't remove meanwhile.
 */
async function gitPipe(
  cwd: string,
  first: { args: string[]; stdin?: string },
  second: string[] | null,
  signal: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal.throwIfAborted();
  const env = childEnvironment({ GIT_TERMINAL_PROMPT: "0" });
  const opts = { cwd, env, windowsHide: true } as const;
  const a = spawn("git", first.args, opts);
  const b = second ? spawn("git", second, opts) : null;
  let stdout = "";
  let stderr = "";
  (b ?? a).stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  const children = b ? [a, b] : [a];
  const stop = () => children.forEach(endChild);
  signal.addEventListener("abort", stop, { once: true });
  for (const child of children) {
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    // The reader may stop early (an error): the writer's broken pipe is that, not a second failure.
    child.stdin.on("error", () => {});
  }
  if (b) {
    a.stdout.pipe(b.stdin);
    // With no reader left, the writer would wait on a full pipe forever.
    b.stdin.on("close", () => a.stdout.destroy());
  }
  a.stdin.end(first.stdin ?? "");
  let failure: Error | null = null;
  const ended = (child: ChildProcess) =>
    new Promise<number>((resolve) => {
      // "close" follows it, as it does a program that couldn't be started.
      child.on("error", (error) => (failure ??= error));
      child.on("close", (code) => resolve(code ?? 1));
    });
  const [firstCode, code] = await Promise.all([ended(a), b ? ended(b) : 0]);
  signal.removeEventListener("abort", stop);
  signal.throwIfAborted();
  if (failure) throw failure as Error;
  return { code: code || firstCode, stdout, stderr };
}

const gitFailure = (what: string, result: { stderr: string; stdout: string }) =>
  new Error(`git ${what} failed: ${(result.stderr || result.stdout).trim().slice(0, 300) || "no reason given"}`);

/** Each local branch's reflog entries, newest first. A branch with no reflog has none. */
async function reflogs(cwd: string, runGit: RunGit): Promise<Map<string, ReflogEntry[]>> {
  const refs = await runGit(["for-each-ref", "--format=%(refname)", "refs/heads/"], cwd);
  if (refs.code !== 0) throw gitFailure("for-each-ref", refs);
  const out = new Map<string, ReflogEntry[]>();
  for (const ref of refs.stdout.split("\n").filter(Boolean)) {
    const log = await runGit(["log", "-g", "--date=unix", "--format=%H%x00%gd%x00%gs%x00%aI%x00%s", ref, "--"], cwd);
    // A branch whose reflog is gone (expired, or never kept) has nothing to say.
    if (log.code !== 0) continue;
    const entries = log.stdout.split("\n").flatMap((line): ReflogEntry[] => {
      const [hash = "", selector = "", action = "", authoredAt = "", subject = ""] = line.split("\0");
      const at = Number(/@\{(\d+)\}$/.exec(selector)?.[1]);
      return /^[0-9a-f]{40,64}$/.test(hash) && Number.isFinite(at) ? [{ hash, at, action, authoredAt, subject }] : [];
    });
    out.set(ref.slice("refs/heads/".length), entries);
  }
  return out;
}

/** `git patch-id --stable` of each commit; one with no diff (empty, or a merge) is left out. */
async function patchIds(cwd: string, hashes: readonly string[], signal: AbortSignal): Promise<Map<string, string>> {
  if (hashes.length === 0) return new Map();
  const result = await gitPipe(
    cwd,
    {
      args: ["log", "--stdin", "--no-walk=unsorted", "-p", ...SAME_DIFF, "--format=commit %H"],
      stdin: `${hashes.join("\n")}\n`,
    },
    ["patch-id", "--stable"],
    signal,
  );
  if (result.code !== 0) throw gitFailure("patch-id", result);
  const ids = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const [patch, commit] = line.trim().split(" ");
    if (patch && commit) ids.set(commit, patch);
  }
  return ids;
}

/** The patch id of everything from `from`'s parent to `to`, as one diff; null when it can't be read. */
async function combinedPatchId(cwd: string, from: string, to: string, signal: AbortSignal): Promise<string | null> {
  const result = await gitPipe(
    cwd,
    { args: ["diff-tree", "-p", ...SAME_DIFF, `${from}^`, to] },
    ["patch-id", "--stable"],
    signal,
  );
  if (result.code !== 0) return null;
  return result.stdout.trim().split(" ")[0] || null;
}

/** A counted entry: one the reflog says was made here, with what it replaced when it was an amend. */
interface Made {
  entry: ReflogEntry;
  branch: string;
  replaces: string | null;
}

/**
 * The commits made here since `since` (seconds), each once, with their patch ids: what a local branch's reflog says
 * was committed or picked here, less a `git merge --squash` result on the default branch, which is the commits of a
 * branch counted already.
 */
export async function readCommits(input: {
  cwd: string;
  runGit: RunGit;
  since: number | null;
  branches: Readonly<Record<string, string>>;
  signal: AbortSignal;
}): Promise<ActivityCommit[]> {
  const { cwd, since, signal } = input;
  // A read that was stopped leaves no git going: the runner may be closing, and its checkout be on its way out.
  const runGit = stoppableGit(input.runGit, signal);
  const logs = await reflogs(cwd, runGit);
  /** Every entry made here, of all time, per branch, oldest first: what a squash is compared with. */
  const madeOf = new Map<string, Made[]>();
  for (const [branch, entries] of logs) {
    const made: Made[] = [];
    entries.forEach((entry, i) => {
      if (!MADE_HERE.test(entry.action)) return;
      // The entry before an amend (the next one here, newest first) is the commit it took the place of, when that was
      // made here on this branch too. After a pull, a new branch or a rebase it is a commit this read never counted
      // here (another machine's, another branch's, a rebased copy), which isn't the amend's to take away.
      const before = entries[i + 1];
      const replaces =
        entry.action.startsWith("commit (amend)") && before && MADE_HERE.test(before.action) ? before.hash : null;
      made.push({ entry, branch, replaces });
    });
    if (made.length > 0) madeOf.set(branch, made.reverse());
  }
  const counted = new Map<string, Made>();
  for (const made of madeOf.values()) {
    for (const m of made) {
      if (since !== null && m.entry.at < since) continue;
      if (!counted.has(m.entry.hash)) counted.set(m.entry.hash, m);
    }
  }
  if (counted.size === 0) return [];
  const ids = await patchIds(cwd, [...counted.keys()], signal);

  // A squash merged here is the default branch's commit with a branch's whole diff, or git's own subject for one.
  const defaultBranch = await defaultBranchOf(runGit, cwd);
  const onDefault = [...counted.values()].filter((m) => m.branch === defaultBranch);
  const squashes = new Set<string>();
  if (onDefault.length > 0) {
    const others = [...madeOf]
      .filter(([branch]) => branch !== defaultBranch)
      .sort(([, a], [, b]) => b.at(-1)!.entry.at - a.at(-1)!.entry.at)
      .slice(0, SQUASH_BRANCHES_MAX);
    const branchDiffs = new Set<string>();
    for (const [, made] of others) {
      const id = await combinedPatchId(cwd, made[0]!.entry.hash, made.at(-1)!.entry.hash, signal);
      if (id) branchDiffs.add(id);
    }
    for (const m of onDefault) {
      const id = ids.get(m.entry.hash);
      if (m.entry.subject.startsWith(SQUASH_SUBJECT) || (id && branchDiffs.has(id))) squashes.add(m.entry.hash);
    }
  }

  return [...counted.values()]
    .filter((m) => !squashes.has(m.entry.hash))
    .map((m) => ({
      hash: m.entry.hash,
      // A commit with no diff has no patch id; its hash stands in, so it still counts once.
      patchId: ids.get(m.entry.hash) ?? m.entry.hash,
      authoredAt: m.entry.authoredAt,
      branch: m.branch,
      // Own keys only: a branch named `constructor` would otherwise find Object's, and fail the whole report.
      taskId: Object.hasOwn(input.branches, m.branch) ? input.branches[m.branch]! : null,
      subject: m.entry.subject.slice(0, SUBJECT_MAX),
      replaces: m.replaces,
    }));
}

/** What a session or thread was asked for under, keyed as its rows are stored. */
const usageKey = (harness: UsageHarness, sessionId: string) => `${harness}:${sessionId.toLowerCase()}`;

/**
 * The newest `max` of `items` by `at`, in their own order. A report past the contract's bounds would fail whole at
 * Cortex, and then again from the same place on every read, so the oldest go: an undercount, rather than nothing.
 */
const newest = <T>(items: readonly T[], max: number, at: (item: T) => string): T[] => {
  if (items.length <= max) return [...items];
  const kept = new Set([...items].sort((a, b) => at(b).localeCompare(at(a))).slice(0, max));
  return items.filter((item) => kept.has(item));
};

/** `activity.read` on a runner: its commits in the project's checkout and its agents' usage. */
export function activityReadOperation(deps: {
  runGit: RunGit;
  usage: Pick<UsageService, "report">;
  now?: () => Date;
}): MachineOperation<typeof ACTIVITY_READ_OPERATION.args> {
  return defineOperation({
    spec: ACTIVITY_READ_OPERATION,
    async run({ args, cwd, signal }): Promise<ActivityReport> {
      // Taken before anything is read, so what lands meanwhile is read again next time rather than missed.
      const readTo = (deps.now?.() ?? new Date()).toISOString();
      const since = args.since === null ? null : Math.floor(Date.parse(args.since) / 1000);
      // A folder project with no repository has no commits, only its agents' usage.
      const read = isPlainFolder(cwd)
        ? []
        : await readCommits({ cwd, runGit: deps.runGit, since, branches: args.branches, signal });
      const commits = newest(read, ACTIVITY_COMMITS_MAX, (c) => c.authoredAt);
      const taskOf = new Map<string, string>([
        ...args.sessions.map((s) => [usageKey(s.harness, s.sessionId), s.taskId] as const),
        ...args.threads.map((t) => [usageKey("t3", t.threadId), t.taskId] as const),
      ]);
      const reports = await deps.usage.report({
        sessions: args.sessions,
        threads: args.threads.map((t) => t.threadId),
        since: args.since,
      });
      const usage = reports.flatMap((r): ActivityUsage[] => {
        const taskId = taskOf.get(usageKey(r.key.harness, r.key.sessionId));
        if (!taskId) return [];
        return [
          {
            taskId,
            harness: r.key.harness,
            sessionId: r.key.sessionId,
            behind: r.behind.slice(0, ACTIVITY_LINKS_MAX),
            rows: newest(r.rows, ACTIVITY_ROWS_MAX, (row) => row.day).map((row) => ({
              harness: row.harness,
              sessionId: row.sessionId,
              sourceFile: row.sourceFile,
              day: row.day,
              model: row.model,
              source: row.source,
              purpose: row.purpose,
              tokens: row.tokens,
              reportedCostUsd: row.reportedCostUsd,
            })),
          },
        ];
      });
      return { commits, usage, readTo };
    },
  });
}
