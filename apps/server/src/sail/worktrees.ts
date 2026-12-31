import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { LEGACY_SAIL_BRANCH_PREFIX, normalizeWorkspaceKey, type TaskLink } from "@repo/contracts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { messageOf } from "../integrations/util.ts";
import { installPushGuard, type PushGuard } from "./pushGuard.ts";

// Git worktrees for Sail's headless runs. Each run gets its own, under the board's data dir, so an agent never
// works in the user's checkout and runs side by side never share one.

/** The prefix of every branch Sail creates. */
export const SAIL_BRANCH_PREFIX = "sail/";

/** The prefixes of branches cleanup may delete: Sail's, and the one its branches had before it had its name. */
export const SAIL_BRANCH_PREFIXES: readonly string[] = [SAIL_BRANCH_PREFIX, LEGACY_SAIL_BRANCH_PREFIX];

export interface WorktreeRequest {
  /** The project's folder: any checkout of the repository. */
  repo: string;
  /** Where Sail keeps its worktrees. */
  root: string;
  /** Names the worktree with the run: the task's number, or another short tag for a run with no task (`pr42`). */
  taskNumber: number | string;
  runId: string;
  /** The ref a new branch starts from. Defaults to the default branch (origin's copy when there is one). */
  baseRef?: string | null | undefined;
  /** An existing branch to work on instead, e.g. a pull request's. Never the default branch, unless `readOnly`. */
  branch?: string | null | undefined;
  /** The agent can't push (a reviewer), so reading the default branch is harmless. */
  readOnly?: boolean | undefined;
  /** The new branch's prefix: Sail's by default; sessions the user starts from the board use their own. */
  branchPrefix?: string | undefined;
  /** Start from origin's copy of `baseRef` when there is one: a branch others merge into, such as an epic's. */
  baseFromOrigin?: boolean | undefined;
  /** Give the worktree a pre-push hook that refuses force, delete and default-branch pushes (installPushGuard). */
  pushGuard?: boolean | undefined;
  /** The branch the pull request goes into, which the guard refuses pushes to as well. */
  prBase?: string | null | undefined;
}

export interface Worktree {
  path: string;
  /** The local branch the worktree has checked out, always a new `sail/…` one (or `branchPrefix`'s). */
  branch: string;
  /** The branch on origin the work goes to: `branch` itself, or the existing branch asked for. */
  pushTo: string;
  defaultBranch: string | null;
  /** The push guard, with `pushGuard`: armPushGuard points the agent's git at it at the start of each run. */
  pushGuard: PushGuard | null;
  /** The repository has no `origin` (a Cortex project known by its machine and folder): nothing to push to. */
  noOrigin?: true;
  /** Why the fetch before it failed, when it did: the worktree is made from what the clone had, which may be old. */
  fetchError?: string;
}

/** Whether `child` is `parent` or inside it. By whole names: a folder named `..b` is inside like any other. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The path with its existing part resolved the way the file system names it, so two spellings of one folder compare
 * equal: a Windows short name (`RUNNER~1`) and its long name, or a symlink and its target. The part that doesn't
 * exist yet is kept as given.
 */
export function canonicalPath(path: string): string {
  // The spelling as given first, not tidied: a `..` after a link names the link target's parent, which only the file
  // system knows (`alias/..` where `alias` leads to `notes/child` is `notes`). Windows takes `..` off before it looks.
  try {
    return realpathSync.native(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`);
  } catch {
    // Not there (yet): its nearest existing folder below.
  }
  const full = resolve(path);
  let existing = full;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    return join(realpathSync.native(existing), relative(existing, full));
  } catch {
    return full;
  }
}

/**
 * The one key a folder is known by on this machine: its real path, and on Windows also lowercased with its slashes
 * one way. Judging a folder project's folder, finding its project, its ownership and the one-run lock in a plain
 * folder all use it, so no spelling (a link, `..` after one, a trailing slash, another case on Windows) reads as two
 * folders to one and one to another. Elsewhere the real path is used as it is: a backslash or a space is part of a name
 * there, so `a\b` is another folder than `a/b`.
 */
export const folderKey = (path: string): string => keyOfReal(canonicalPath(path));

/** `folderKey` of a path already resolved to where it really is. */
export const keyOfReal = (real: string): string => (process.platform === "win32" ? normalizeWorkspaceKey(real) : real);

const safeName = (name: string) => name.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";

/**
 * The repository's default branch: origin's HEAD, else a local main or master. Null when there is no telling,
 * in which case Sail can only work on a branch it is given a base for.
 */
export async function defaultBranchOf(runGit: RunGit, repo: string): Promise<string | null> {
  const head = await runGit(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo);
  if (head.code === 0 && head.stdout.trim().startsWith("origin/")) return head.stdout.trim().slice("origin/".length);
  for (const name of ["main", "master"]) {
    if (await refExists(runGit, repo, `refs/heads/${name}`)) return name;
  }
  return null;
}

/** The branch a checkout is on; null when it isn't on one. */
async function currentBranchOf(runGit: RunGit, repo: string): Promise<string | null> {
  const current = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], repo);
  return current.code === 0 && current.stdout.trim() ? current.stdout.trim() : null;
}

export const refExists = async (runGit: RunGit, repo: string, ref: string) =>
  (await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo)).code === 0;

const gitError = (what: string, result: { stderr: string; stdout: string }) =>
  new Error(`${what}: ${(result.stderr || result.stdout).trim().slice(0, 300) || "git failed"}`);

/** Fetches origin; why it failed, or null. */
const fetchOrigin = (runGit: RunGit, checkout: string): Promise<string | null> =>
  runGit(["fetch", "--quiet", "origin"], checkout).then(
    (fetched) => (fetched.code === 0 ? null : gitError("Couldn't fetch origin", fetched).message),
    (error: unknown) => `Couldn't fetch origin: ${messageOf(error)}`,
  );

/**
 * Makes a worktree for one run: a new `sail/<task#>-<run>` branch from the base ref, or from an existing
 * branch's tip when one is given (the agent then pushes to that branch). The new branch tracks nothing, so a bare
 * `git push` can't land on the branch it started from. Refuses the default branch and any folder in the checkout.
 */
export async function createWorktree(runGit: RunGit, req: WorktreeRequest): Promise<Worktree> {
  // Spawning in a missing folder fails the way a missing git does; say which it is.
  if (!existsSync(req.repo)) throw new Error(`The project folder ${req.repo} doesn't exist`);
  const top = await runGit(["rev-parse", "--show-toplevel"], req.repo);
  if (top.code !== 0) throw new Error(`${req.repo} isn't a git repository`);
  const checkout = resolve(top.stdout.trim());
  const hasOrigin = (await runGit(["remote", "get-url", "origin"], checkout)).code === 0;
  // A repository with no origin (a Cortex project known by its machine and folder) and no main or master: the branch
  // its folder is on is the one the user works on, so a run starts from it.
  const defaultBranch =
    (await defaultBranchOf(runGit, checkout)) ?? (hasOrigin ? null : await currentBranchOf(runGit, checkout));
  // Best effort: offline (or timed out), the local refs still give a starting point.
  const fetchError = hasOrigin ? await fetchOrigin(runGit, checkout) : null;

  for (const name of [req.branch, req.baseRef]) {
    // Refs reach git as arguments; one starting with "-" would be read as an option.
    if (name?.startsWith("-")) throw new Error(`Not a branch name: ${name}`);
  }

  let start: string;
  let pushTo: string | null = null;
  if (req.branch) {
    if (req.branch === defaultBranch && !req.readOnly) {
      throw new Error(`Sail doesn't work on the default branch (${defaultBranch})`);
    }
    if (hasOrigin && (await refExists(runGit, checkout, `refs/remotes/origin/${req.branch}`))) {
      start = `origin/${req.branch}`;
    } else if (await refExists(runGit, checkout, `refs/heads/${req.branch}`)) {
      start = req.branch;
    } else {
      // With the fetch failed, the branch may well be there: what stopped the fetch is what's wrong.
      throw new Error(`${fetchError ? `${fetchError}. ` : ""}No branch ${req.branch} to work on`);
    }
    pushTo = req.branch;
  } else if (req.baseRef) {
    start =
      req.baseFromOrigin && hasOrigin && (await refExists(runGit, checkout, `refs/remotes/origin/${req.baseRef}`))
        ? `origin/${req.baseRef}`
        : req.baseRef;
  } else if (defaultBranch) {
    start =
      hasOrigin && (await refExists(runGit, checkout, `refs/remotes/origin/${defaultBranch}`))
        ? `origin/${defaultBranch}`
        : defaultBranch;
  } else {
    throw new Error(`Can't tell ${checkout}'s default branch, so there is no base to start a worktree from`);
  }

  const name = `${req.taskNumber}-${req.runId.slice(0, 8)}`;
  const branch = `${req.branchPrefix ?? SAIL_BRANCH_PREFIX}${name}`;
  const path = join(resolve(req.root), safeName(basename(checkout)), name);
  const realPath = canonicalPath(path);
  const realCheckout = canonicalPath(checkout);
  if (isInside(realPath, realCheckout) || isInside(realCheckout, realPath)) {
    throw new Error(`Sail's worktree folder ${req.root} overlaps the checkout ${checkout}`);
  }
  if (existsSync(path)) throw new Error(`${path} already exists`);
  mkdirSync(dirname(path), { recursive: true });
  const added = await runGit(["worktree", "add", "--no-track", "-b", branch, path, start], checkout);
  if (added.code !== 0) {
    const refused = gitError(`Couldn't add a worktree from ${start}`, added);
    if (!fetchError || (await refExists(runGit, checkout, start))) throw refused;
    // As for a branch that isn't there: with the fetch failed, the base may only be missing here.
    throw new Error(`${fetchError}. ${refused.message}`);
  }
  // For whoever pushes the work later without having made the worktree (fleet/runner/leftovers.ts). Best effort.
  if (pushTo && !req.readOnly) await runGit(["config", pushToKey(branch), pushTo], checkout).catch(() => null);
  let pushGuard: PushGuard | null = null;
  if (req.pushGuard) {
    try {
      pushGuard = await installPushGuard(runGit, path, defaultBranch, req.prBase ?? null);
    } catch (error) {
      // An agent must not work where its pushes aren't guarded; nothing has happened in the worktree yet.
      await runGit(["worktree", "remove", "--force", path], checkout).catch(() => null);
      await runGit(["branch", "-D", branch], checkout).catch(() => null);
      throw error;
    }
  }
  return {
    path,
    branch,
    pushTo: pushTo ?? branch,
    defaultBranch,
    pushGuard,
    ...(hasOrigin ? {} : { noOrigin: true }),
    ...(fetchError ? { fetchError } : {}),
  };
}

/** The git config a worktree's branch keeps the branch on origin its work goes to in. */
const pushToKey = (branch: string): string => `branch.${branch}.agentpushto`;

/**
 * The branch on origin the work on a local branch goes to: the one its worktree was made for (a pull request's), the
 * one it tracks, else its own name. A branch that tracks the default branch was started from it, not made for it. So may
 * one that tracks another task's branch have been: a tracked one counts only when it is among `known`.
 */
export async function pushToOf(
  runGit: RunGit,
  cwd: string,
  branch: string,
  known: ReadonlySet<string>,
): Promise<string> {
  const recorded = await runGit(["config", "--get", pushToKey(branch)], cwd);
  if (recorded.code === 0 && recorded.stdout.trim()) return recorded.stdout.trim();
  if (await refExists(runGit, cwd, `refs/remotes/origin/${branch}`)) return branch;
  const remote = await runGit(["config", "--get", `branch.${branch}.remote`], cwd);
  const merge = await runGit(["config", "--get", `branch.${branch}.merge`], cwd);
  const tracked = merge.stdout.trim().replace(/^refs\/heads\//, "");
  if (remote.stdout.trim() !== "origin" || merge.code !== 0 || !tracked) return branch;
  if (!known.has(tracked)) return branch;
  return tracked === (await defaultBranchOf(runGit, cwd)) ? branch : tracked;
}

/** What the task's merged PRs ended at, as the board polled them. */
export function mergedHeadsOf(links: readonly TaskLink[]): string[] {
  return links.flatMap((l) =>
    l.kind === "pr" &&
    l.snapshot?.state === "merged" &&
    l.snapshot.headOid &&
    /^[0-9a-f]{7,64}$/.test(l.snapshot.headOid)
      ? [l.snapshot.headOid]
      : [],
  );
}

/**
 * Whether `ref`'s tip is one of the merged PRs' heads, or behind one: its work is in what merged, even when the PR was
 * squashed and git's own merge check can't see it. False when git can't tell.
 */
export async function tipInMerged(
  runGit: RunGit,
  repo: string,
  ref: string,
  mergedHeads: readonly string[],
): Promise<boolean> {
  if (mergedHeads.length === 0) return false;
  const tip = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo);
  if (tip.code !== 0) return false;
  for (const head of mergedHeads) {
    const behind = await runGit(["merge-base", "--is-ancestor", tip.stdout.trim(), head], repo);
    if (behind.code === 0) return true;
  }
  return false;
}

/** How deep under a worktree folder one is: `sessions/<repo>/<name>` at most. */
const WORKTREE_DEPTH = 3;

/** The worktrees in the folder `root`, whoever's they are. */
export function worktreesUnder(root: string, depth = WORKTREE_DEPTH): string[] {
  if (existsSync(join(root, ".git"))) return [root];
  if (depth === 0 || !existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => worktreesUnder(join(root, entry.name), depth - 1));
}

/**
 * Those of `worktrees` with changes that aren't committed, which are nowhere else: a commit is in the repository the
 * worktree is of. One git can't read counts too: nobody knows what is in it.
 */
export async function uncommittedWork(runGit: RunGit, worktrees: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of worktrees) {
    const status = await runGit(["status", "--porcelain"], path).catch(() => null);
    if (!status || status.code !== 0 || status.stdout.trim()) found.push(path);
  }
  return found;
}

/**
 * The git folder of the checkout a worktree belongs to, by the link git keeps in the worktree's `.git`; null when it can't
 * be told. Removing a worktree starts git in that checkout, which may be on a drive that doesn't answer while the worktree
 * is on the runner's own disk: so it is looked up or opened first, and this asks only the worktree's disk.
 */
export function repositoryOfWorktree(path: string): string | null {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try {
      const link = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1]?.trim();
      // `<git folder>/worktrees/<name>`
      return link ? dirname(dirname(resolve(dir, link))) : null;
    } catch {
      // Not the worktree's top, or a folder of its own.
    }
    if (dirname(dir) === dir) return null;
  }
}

export type RemoveOutcome = "removed" | "dirty" | "missing" | "has commits";

/**
 * Whether a run's branch has commits of its own: ones on no branch of `origin`. True when git can't tell (no such
 * branch, no `origin`), so nothing is deleted on a guess.
 */
export async function hasOwnCommits(runGit: RunGit, repo: string, branch: string): Promise<boolean> {
  const counted = await runGit(["rev-list", "--count", branch, "--not", "--remotes=origin"], repo);
  return counted.code !== 0 || Number(counted.stdout.trim()) !== 0;
}

/**
 * Deletes a run's branch. One with nothing of its own (an agent that stood down, or whose commits are all pushed) goes
 * by force, since git's own merge check would keep it for ever; one with commits only pushed nowhere is deleted only
 * when git sees it merged (`git branch -d`), so they are never lost.
 */
export async function deleteRunBranch(runGit: RunGit, repo: string, branch: string): Promise<boolean> {
  const own = await hasOwnCommits(runGit, repo, branch);
  return (await runGit(["branch", own ? "-d" : "-D", branch], repo)).code === 0;
}

/**
 * Removes a run's worktree unless it has uncommitted changes, and its branch with it (deleteRunBranch) when that is
 * under one of `branchPrefixes` (Sail's by default). With `onlyEmpty`, a worktree whose branch has commits of its
 * own is kept too ("has commits"). With `mergedBranch` the branch is deleted by force: its work is known to be merged.
 */
export async function removeWorktree(
  runGit: RunGit,
  path: string,
  opts: { onlyEmpty?: boolean; branchPrefixes?: readonly string[]; mergedBranch?: boolean } = {},
): Promise<RemoveOutcome> {
  if (!existsSync(path)) return "missing";
  const status = await runGit(["status", "--porcelain"], path);
  if (status.code !== 0) throw gitError(`Couldn't read ${path}`, status);
  if (status.stdout.trim()) return "dirty";
  const head = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], path);
  const branch = head.code === 0 ? head.stdout.trim() : "";
  // The first worktree listed is the main checkout, which runs the removal.
  const list = await runGit(["worktree", "list", "--porcelain"], path);
  const main = /^worktree (.+)$/m.exec(list.stdout)?.[1]?.trim();
  if (list.code !== 0 || !main) throw gitError(`Couldn't find the checkout ${path} belongs to`, list);
  if (opts.onlyEmpty && (!branch || (await hasOwnCommits(runGit, main, branch)))) return "has commits";
  const removed = await runGit(["worktree", "remove", path], main);
  if (removed.code !== 0) throw gitError(`Couldn't remove ${path}`, removed);
  const prefixes = opts.branchPrefixes ?? SAIL_BRANCH_PREFIXES;
  if (prefixes.some((prefix) => branch.startsWith(prefix))) {
    // A branch the caller knows merged (squashed, so git can't tell) goes by force.
    if (opts.mergedBranch) await runGit(["branch", "-D", branch], main);
    else await deleteRunBranch(runGit, main, branch);
  }
  return "removed";
}
