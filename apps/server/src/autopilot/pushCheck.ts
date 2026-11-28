import type { RunGit } from "../integrations/backup.ts";

// The check after each headless task run (docs/features/autopilot.md#the-push-check): the push guard is a guard rail
// that `git push --no-verify` skips, so after the run the clone's own record of what it pushed is read. A push updates
// the clone's remote-tracking ref (`refs/remotes/origin/<branch>`) and logs it in that ref's reflog as "update by
// push", whatever harness or flags made it. Within the run's time window, a push to the default branch or a push of
// the run's branch that doesn't build on what was there flags the run. Detect and flag only: nothing is reverted.

/** The run's refs and where they stood just before the agent started (startPushCheck). */
export interface PushCheckStart {
  /** When the window opened, in ms. */
  at: number;
  defaultBranch: string | null;
  /** The branch on origin the run pushes to. */
  branch: string;
  /** Each checked branch's remote-tracking commit at the start, null when origin had none. */
  heads: Record<string, string | null>;
  /** The worktree's HEAD at the start: what the run started from isn't the run's own. */
  head: string | null;
  /** Each checked branch's reflog at the start, newest first, to tell the run's entries from those just before it. */
  logs: Record<string, ReflogEntry[] | null>;
}

/** A push the run made that it shouldn't have. */
export interface FlaggedPush {
  kind: "default_branch" | "rewrite";
  /** The branch on origin, e.g. `main`. */
  branch: string;
  /** What origin had before the push, as this clone knew it; null when the push made the branch. */
  from: string | null;
  to: string;
}

export interface PushCheck {
  flagged: FlaggedPush[];
  /** Why a branch couldn't be checked: never read as clean. */
  unknown: string[];
}

const trackingRef = (branch: string) => `refs/remotes/origin/${branch}`;

const branchesOf = (start: Pick<PushCheckStart, "defaultBranch" | "branch">) =>
  [start.defaultBranch, start.branch].filter((b, i, all): b is string => Boolean(b) && all.indexOf(b) === i);

const headOf = async (runGit: RunGit, cwd: string, branch: string): Promise<string | null> => {
  const parsed = await runGit(["rev-parse", "--verify", "--quiet", `${trackingRef(branch)}^{commit}`], cwd);
  return parsed.code === 0 ? parsed.stdout.trim() : null;
};

/** Opens the window: notes the time and where the run's branches stand on origin, as this clone knows them. */
export async function startPushCheck(
  runGit: RunGit,
  cwd: string,
  refs: { defaultBranch: string | null; branch: string },
  now: () => number = Date.now,
): Promise<PushCheckStart> {
  const at = now();
  const heads: Record<string, string | null> = {};
  const logs: Record<string, ReflogEntry[] | null> = {};
  for (const branch of branchesOf(refs)) {
    heads[branch] = await headOf(runGit, cwd, branch);
    const log = heads[branch] === null ? [] : await readReflog(runGit, cwd, trackingRef(branch));
    // Unreadable now: the end falls back to the time window.
    logs[branch] = typeof log === "string" ? null : log;
  }
  const head = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], cwd)).stdout.trim() || null;
  return { at, defaultBranch: refs.defaultBranch, branch: refs.branch, head, heads, logs };
}

/** A reflog entry: the commit the ref was set to, when (in seconds) and why. */
export interface ReflogEntry {
  oid: string;
  at: number;
  subject: string;
}

/** A ref's reflog, newest first; git's reason instead when it can't be read. */
async function readReflog(runGit: RunGit, cwd: string, ref: string): Promise<ReflogEntry[] | string> {
  const listed = await runGit(["reflog", "show", "--date=unix", "--format=%H%x09%gD%x09%gs", ref, "--"], cwd);
  if (listed.code !== 0) return listed.stderr.trim() || `exit ${listed.code}`;
  const entries: ReflogEntry[] = [];
  for (const line of listed.stdout.split("\n")) {
    const [oid, selector, ...subject] = line.split("\t");
    const at = /@\{(\d+)\}$/.exec(selector ?? "")?.[1];
    if (!oid || !at) continue;
    entries.push({ oid: oid.trim(), at: Number(at), subject: subject.join("\t") });
  }
  return entries;
}

const sameEntry = (a: ReflogEntry | undefined, b: ReflogEntry | undefined) =>
  a !== undefined && b !== undefined && a.oid === b.oid && a.at === b.at && a.subject === b.subject;

/**
 * The entries added since the start, oldest first. The reflog only grows at its newest end, so they are the ones above
 * the start's newest entry; when that no longer lines up (git expired old entries meanwhile), those since the second
 * the run started (or when the start's reflog couldn't be read).
 */
function entriesSince(start: ReflogEntry[] | null, now: ReflogEntry[], fromSecond: number): ReflogEntry[] {
  const added = start ? now.length - start.length : -1;
  if (start && added >= 0 && (start.length === 0 || sameEntry(now[added], start[0]))) {
    return now.slice(0, added).reverse();
  }
  return now.filter((e) => e.at >= fromSecond).reverse();
}

/**
 * HEAD reflog entries that only move HEAD to a commit that already existed (a checkout, a reset, a fast-forward, the
 * start or finish of a rebase or of a `git pull --rebase`, the worktree's creation), so they say nothing about what the
 * run made. A finish repeats the last pick's commit, or, for a rebase with nothing to pick, is the commit it rebased onto.
 * Anything else counts as the run's own commit.
 */
const MOVED_ONLY = /^($|checkout:|reset:|branch:|clone:)|: Fast-forward$|\((start|finish)\)/;

const short = (oid: string | null) => (oid ? oid.slice(0, 7) : "nothing");

/**
 * Closes the window: reads the reflogs of `origin/<default>` and `origin/<run branch>` for pushes made since `start`,
 * keeping only the run's own: a default-branch push of a commit that builds on one the run made, so a push the user
 * made from the same clone isn't the run's, and a rewrite of the run's branch to a commit its HEAD was on. A reflog that is turned off, missing or emptied (expired) gives `unknown` for that branch.
 */
export async function checkRunPushes(runGit: RunGit, cwd: string, start: PushCheckStart): Promise<PushCheck> {
  const flagged: FlaggedPush[] = [];
  const unknown: string[] = [];
  const git = (args: string[]) => runGit(args, cwd);

  const logging = await git(["config", "--get", "--type=bool", "core.logAllRefUpdates"]);
  if (logging.code === 0 && logging.stdout.trim() === "false") {
    return { flagged, unknown: ["the clone's reflog is turned off (core.logAllRefUpdates is false)"] };
  }
  const fromSecond = Math.floor(start.at / 1000);
  if (!start.defaultBranch)
    unknown.push("the repository's default branch isn't known, so pushes to it weren't checked");
  // The worktree's own HEAD reflog (each worktree keeps one): the commits the run's HEAD has been on during the run.
  const headLog = await readReflog(runGit, cwd, "HEAD");
  const made =
    typeof headLog === "string" ? [] : headLog.filter((e) => e.at >= fromSecond && !MOVED_ONLY.test(e.subject));
  const ownCommits = [...new Set(made.map((e) => e.oid))];
  const current = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim() || null;
  const isAncestor = async (oid: string, of: string) =>
    (await git(["merge-base", "--is-ancestor", oid, of])).code === 0;
  /**
   * Whether a pushed commit is the run's: it builds on a commit the run made (committed, merged, rebased), or on one of
   * the commits of the branch it started on. A commit the
   * user pushed from the same clone isn't, even once the run merges it in. With no HEAD reflog to go by, whether the
   * worktree's HEAD has it.
   */
  const runMade = async (oid: string) => {
    if (typeof headLog === "string" || headLog.length === 0)
      return current !== null && (await isAncestor(oid, current));
    for (const own of ownCommits) {
      if (own === start.head || (start.head !== null && (await isAncestor(own, start.head)))) continue;
      if (await isAncestor(own, oid)) return true;
    }
    // A run on an existing branch (a PR's) starts with that branch's commits: pushing any of them to the default
    // branch is the run's too. They are the start HEAD's commits the default branch didn't have at the start.
    if (start.head === null) return false;
    const base = await git(["merge-base", start.head, oid]);
    if (base.code !== 0) return false;
    const startDefault = start.defaultBranch ? (start.heads[start.defaultBranch] ?? null) : null;
    return startDefault === null || !(await isAncestor(base.stdout.trim(), startDefault));
  };
  /** Whether the run's HEAD was on the pushed commit, or on one holding it, at any point (a reset counts). */
  const runHad = async (oid: string) => {
    const seen = typeof headLog === "string" ? [] : headLog.filter((e) => e.at >= fromSecond).map((e) => e.oid);
    for (const at of new Set([...(current ? [current] : []), ...seen])) if (await isAncestor(oid, at)) return true;
    return false;
  };

  for (const branch of branchesOf(start)) {
    const before = start.heads[branch] ?? null;
    const after = await headOf(runGit, cwd, branch);
    if (after === null) {
      // A deleted remote-tracking ref takes its reflog with it (a push that deleted the branch, or a prune).
      if (before !== null) unknown.push(`origin/${branch} is gone, and its reflog with it`);
      continue;
    }
    const entries = await readReflog(runGit, cwd, trackingRef(branch));
    if (typeof entries === "string") {
      unknown.push(`git couldn't read the reflog of origin/${branch}: ${entries}`);
      continue;
    }
    if (entries.length === 0) {
      unknown.push(`origin/${branch} has no reflog (turned off or expired)`);
      continue;
    }
    const added = entriesSince(start.logs[branch] ?? null, entries, fromSecond);
    if (added.length === 0 && after !== before) {
      unknown.push(`origin/${branch} moved during the run but its reflog doesn't say how`);
      continue;
    }
    let previous = before;
    for (const entry of added) {
      const from = previous;
      previous = entry.oid;
      if (!entry.subject.startsWith("update by push")) continue;
      if (branch === start.defaultBranch) {
        if (await runMade(entry.oid)) flagged.push({ kind: "default_branch", branch, from, to: entry.oid });
      } else if (from !== null && !(await isAncestor(from, entry.oid)) && (await runHad(entry.oid))) {
        flagged.push({ kind: "rewrite", branch, from, to: entry.oid });
      }
    }
  }
  return { flagged, unknown };
}

/** The note a flagged run's task gets, naming each ref and its commits. */
export function pushCheckNote(flagged: FlaggedPush[]): string {
  const lines = flagged.map((push) =>
    push.kind === "default_branch"
      ? `- pushed to the default branch: origin/${push.branch} ${short(push.from)} → ${short(push.to)}`
      : `- rewrote its branch (a force-push): origin/${push.branch} ${short(push.from)} → ${short(push.to)}, which doesn't build on ${short(push.from)}`,
  );
  return `Autopilot's push check found pushes this run shouldn't have made:\n${lines.join("\n")}\n\nNothing was reverted. Check origin, and decide whether this task should stay flagged for Autopilot.`;
}

/** What a run records when its pushes couldn't be checked. */
export const pushCheckUnknown = (reasons: string[]) =>
  `Autopilot couldn't check what this run pushed: ${reasons.join("; ")}.`;
