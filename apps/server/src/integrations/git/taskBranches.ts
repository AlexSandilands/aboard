import { linkBranches, type TaskBranch, type TaskSummary, basesOf, type TargetFields } from "@repo/contracts";
import { canonicalPath, defaultBranchOf, isInside } from "../../sail/worktrees.ts";
import type { RunGit } from "../backup/backup.ts";

// The task's own branches for the hand-off dialogs' pickers: its links' branches (contracts' linkBranches), the
// branch each agent session's folder has checked out, and the worktree each branch is checked out in. One
// `git worktree list` answers both git questions, the same way for every harness. See
// docs/features/agent-handoff.md#the-tasks-branches.

export interface GitWorktree {
  path: string;
  /** Null for a detached HEAD. */
  branch: string | null;
}

/** `git worktree list --porcelain`, main checkout first. Prunable entries (their folder is gone) are left out. */
export function parseWorktrees(porcelain: string): GitWorktree[] {
  const out: GitWorktree[] = [];
  for (const block of porcelain.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const path = lines
      .find((l) => l.startsWith("worktree "))
      ?.slice("worktree ".length)
      .trim();
    if (!path || lines.some((l) => l.startsWith("prunable"))) continue;
    const ref = lines
      .find((l) => l.startsWith("branch "))
      ?.slice("branch ".length)
      .trim();
    out.push({ path, branch: ref ? ref.replace(/^refs\/heads\//, "") : null });
  }
  return out;
}

/** The project's worktrees, or none when the folder isn't a repository or git fails. */
export async function worktreesOf(runGit: RunGit, root: string): Promise<GitWorktree[]> {
  const result = await runGit(["worktree", "list", "--porcelain"], root).catch(() => null);
  return result?.code === 0 ? parseWorktrees(result.stdout) : [];
}

/**
 * How the folders of a task's sessions and worktrees are read. Any of them may be on a drive that doesn't answer, so a
 * runner looks them up first (`ownFolder`) and opens one before git starts in it.
 */
export interface WorktreeFolders {
  /** Looks the folders up, before `real` is asked about them. */
  look: (paths: Iterable<string>) => Promise<void>;
  /** Where a folder really is. */
  real: (path: string) => string;
  /** Whether the folder can be read now; true for one that isn't there. */
  opens: (path: string) => Promise<boolean>;
}

export const readNow: WorktreeFolders = {
  look: () => Promise.resolve(),
  real: canonicalPath,
  opens: () => Promise.resolve(true),
};

/** The worktree a folder is in, by where it really is: the innermost one containing it. */
function worktreeAt(worktrees: readonly GitWorktree[], at: string, real: (path: string) => string): GitWorktree | null {
  let best: GitWorktree | null = null;
  for (const w of worktrees) {
    const path = real(w.path);
    if (isInside(at, path) && (!best || isInside(path, real(best.path)))) best = w;
  }
  return best;
}

type SessionLink = Extract<TaskSummary["links"][number], { kind: "agent_session" }>;

export async function taskBranches(input: {
  task: Pick<TaskSummary, "links" | "workingBranch"> & TargetFields;
  /** The project's folder; null when it has none on this machine (only the links' branches are known then). */
  root: string | null;
  defaultBranch: string | null;
  runGit: RunGit;
  /** Already listed by the caller, to save a second git call. */
  worktrees?: readonly GitWorktree[];
  /** This machine's instance id: a session another machine ran names a folder there, not here. */
  machineId?: string;
  folders?: WorktreeFolders;
}): Promise<TaskBranch[]> {
  const { task, root, folders = readNow } = input;
  // Nothing to look up for a task with no links that name or imply a branch.
  if (
    !task.workingBranch?.name &&
    !task.links.some((l) => l.kind === "pr" || l.kind === "t3_thread" || l.kind === "agent_session")
  ) {
    return [];
  }
  const worktrees = input.worktrees ?? (root ? await worktreesOf(input.runGit, root) : []);
  // The project's own folder: usually the main checkout, but a project can live in a linked worktree too.
  const isHere = (link: SessionLink) =>
    !input.machineId || !link.ref.machine || link.ref.machine.id === input.machineId;
  // With no worktrees there is nothing to compare a session's folder with, so it isn't looked at either.
  if (worktrees.length > 0) {
    const sessions = task.links.flatMap((link) =>
      link.kind === "agent_session" && isHere(link) ? [link.ref.cwd] : [],
    );
    await folders.look([...worktrees.map((w) => w.path), ...sessions]);
  }
  const main = (root ? worktreeAt(worktrees, canonicalPath(root), folders.real) : null) ?? worktrees[0] ?? null;
  const branches = linkBranches(task.links, {
    sessionBranch: (link) => {
      if (worktrees.length === 0 || !isHere(link)) return null;
      const at = worktreeAt(worktrees, folders.real(link.ref.cwd), folders.real);
      // A session in the project's own folder says nothing about the task: the folder's branch is whatever the user
      // has checked out now, and planning sessions run there.
      if (!at || at === main) return null;
      return at.branch;
    },
    exclude: [input.defaultBranch, ...basesOf(task)],
    working: task.workingBranch,
  });
  const byBranch = new Map(worktrees.filter((w) => w !== main && w.branch).map((w) => [w.branch!, w.path]));
  return branches.map((b) => ({ ...b, worktreePath: byBranch.get(b.name) ?? null }));
}

/**
 * Local branches, then origin's (without origin/HEAD), and the default branch. Empty when the folder isn't a
 * repository. The three git calls run side by side: one after another they made the dialog wait most of a second.
 */
export async function readBranches(
  runGit: RunGit,
  root: string,
): Promise<{ isRepo: boolean; branches: string[]; defaultBranch: string | null }> {
  const [top, refs, defaultBranch] = await Promise.all([
    runGit(["rev-parse", "--show-toplevel"], root).catch(() => null),
    runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes/origin"], root).catch(() => null),
    defaultBranchOf(runGit, root).catch(() => null),
  ]);
  if (top?.code !== 0) return { isRepo: false, branches: [], defaultBranch: null };
  const names = refs?.code === 0 ? refs.stdout.split("\n").map((l) => l.trim()) : [];
  return {
    isRepo: true,
    branches: names.filter((n) => n && n !== "origin" && n !== "origin/HEAD"),
    defaultBranch,
  };
}

/** The ref a new worktree starts from by default: origin's copy of the default branch first, as Sail's do. */
export function defaultBaseRefOf(branches: readonly string[], defaultBranch: string | null): string | null {
  return (
    (defaultBranch &&
      (branches.find((b) => b === `origin/${defaultBranch}`) ?? branches.find((b) => b === defaultBranch))) ??
    branches[0] ??
    null
  );
}
