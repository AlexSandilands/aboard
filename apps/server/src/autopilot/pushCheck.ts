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
    const log = heads[branch] === null ? [] : await readReflog(runGit, cwd, branch);
    // Unreadable now: the end falls back to the time window.
    logs[branch] = typeof log === "string" ? null : log;
  }
  return { at, defaultBranch: refs.defaultBranch, branch: refs.branch, heads, logs };
}

/** A reflog entry: the commit the ref was set to, when (in seconds) and why. */
export interface ReflogEntry {
  oid: string;
  at: number;
  subject: string;
}

/** The reflog of `origin/<branch>`, newest first; null with git's reason when it can't be read. */
async function readReflog(runGit: RunGit, cwd: string, branch: string): Promise<ReflogEntry[] | string> {
  const listed = await runGit(
    ["reflog", "show", "--date=unix", "--format=%H%x09%gD%x09%gs", trackingRef(branch), "--"],
    cwd,
  );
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

const short = (oid: string | null) => (oid ? oid.slice(0, 7) : "nothing");

/**
 * Closes the window: reads the reflogs of `origin/<default>` and `origin/<run branch>` for pushes made since `start`,
 * keeping only those whose commit is reachable from the worktree's HEAD, so a push the user made from the same clone
 * isn't the run's. A reflog that is turned off, missing or emptied (expired) gives `unknown` for that branch.
 */
export async function checkRunPushes(runGit: RunGit, cwd: string, start: PushCheckStart): Promise<PushCheck> {
  const flagged: FlaggedPush[] = [];
  const unknown: string[] = [];
  const git = (args: string[]) => runGit(args, cwd);

  const logging = await git(["config", "--get", "--type=bool", "core.logAllRefUpdates"]);
  if (logging.code === 0 && logging.stdout.trim() === "false") {
    return { flagged, unknown: ["the clone's reflog is turned off (core.logAllRefUpdates is false)"] };
  }
  const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim() || null;
  const fromSecond = Math.floor(start.at / 1000);
  const reachable = async (oid: string) =>
    head !== null && (await git(["merge-base", "--is-ancestor", oid, head])).code === 0;

  for (const branch of branchesOf(start)) {
    const before = start.heads[branch] ?? null;
    const after = await headOf(runGit, cwd, branch);
    if (after === null) {
      // A deleted remote-tracking ref takes its reflog with it (a push that deleted the branch, or a prune).
      if (before !== null) unknown.push(`origin/${branch} is gone, and its reflog with it`);
      continue;
    }
    const entries = await readReflog(runGit, cwd, branch);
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
      if (!(await reachable(entry.oid))) continue;
      if (branch === start.defaultBranch) {
        flagged.push({ kind: "default_branch", branch, from, to: entry.oid });
      } else if (from !== null && (await git(["merge-base", "--is-ancestor", from, entry.oid])).code !== 0) {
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
