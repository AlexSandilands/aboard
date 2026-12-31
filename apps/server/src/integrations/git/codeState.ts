import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TaskCodeState, TaskSummary, TargetFields } from "@repo/contracts";
import type { RunGit } from "../backup/backup.ts";
import { canonicalPath } from "../../sail/worktrees.ts";
import { parseWorktrees, readNow, taskBranches, type GitWorktree, type WorktreeFolders } from "./taskBranches.ts";

/** What git says of a folder that isn't a repository: nothing to read, rather than a failure to read it. */
const NOT_A_REPOSITORY = /not a git repository/i;

// What the machine with a task's code has that origin doesn't: a move to another machine waits until it is pushed,
// since machines share only what is pushed (ADR 0020). A runner answers `POST /fleet/tasks/:id/code`, with the task
// sent in the request (ADR 0042), which Orchestrate's machine_status asks for.

/** Whether `root` or a folder above it has a `.git`, or one of `worktrees` is there with one. */
async function gitAbout(root: string, worktrees: readonly string[], folders: WorktreeFolders): Promise<boolean> {
  for (let dir = canonicalPath(root); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) break;
  }
  for (const path of worktrees) {
    // One that doesn't answer may have one.
    if (!(await folders.opens(path)) || existsSync(join(path, ".git"))) return true;
  }
  return false;
}

export async function taskCodeState(input: {
  task: Pick<TaskSummary, "links" | "workingBranch"> & TargetFields;
  /** The project's checkout on this machine; null when it has none (then nothing here can be unpushed). */
  root: string | null;
  defaultBranch: string | null;
  runGit: RunGit;
  /** Worktrees this machine made for the task that its links may not name (a runner's Sail runs). */
  worktrees?: readonly string[];
  /** Also read the newest commit on each of the task's branches (`lastCommits`). */
  lastCommits?: boolean;
  /** This machine's instance id: a session another machine ran names a folder there, whatever is at that path here. */
  machineId?: string;
  folders?: WorktreeFolders;
}): Promise<TaskCodeState> {
  const { root, runGit, defaultBranch, folders = readNow } = input;
  // A git that never answered (timed out, not found) is -1: no exit code git gives, so never read as one of its "no".
  const git = (args: string[], cwd: string) =>
    runGit(args, cwd).catch((error: unknown) => ({ code: -1, stdout: "", stderr: String(error) }));
  // The checkout's worktrees, read here so a failure is told from a folder with none: a git that can't read the
  // repository at all leaves everything about it unknown. A folder that isn't a repository (a folder project's) has none.
  let worktrees: GitWorktree[] = [];
  let unreadable = false;
  let notARepository = false;
  if (root) {
    const list = await git(["worktree", "list", "--porcelain"], root);
    if (list.code === 0) worktrees = parseWorktrees(list.stdout);
    // Only a folder with no git about it at all is a plain one: a checkout whose .git (or a task worktree's) is still
    // there but that git can't read (a broken HEAD) may hold work, so it is unknown.
    else if (
      list.code > 0 &&
      NOT_A_REPOSITORY.test(list.stderr) &&
      !(await gitAbout(root, input.worktrees ?? [], folders))
    ) {
      notARepository = true;
    } else unreadable = true;
  }
  const found = await taskBranches({
    task: input.task,
    root,
    defaultBranch,
    runGit,
    worktrees,
    ...(input.machineId ? { machineId: input.machineId } : {}),
    folders,
  });
  // The branch to carry on from: an open PR's head first, then the newest active branch, then any.
  const active = found.filter((b) => !b.inactive);
  const candidates = [
    ...active.filter((b) => b.sources.some((s) => s.kind === "pr" || s.kind === "handover")),
    ...active,
    ...found,
  ].map((b) => b.name);
  if (!root || notARepository) {
    return {
      branch: candidates[0] ?? null,
      unpushed: [],
      dirty: [],
      ...(input.lastCommits ? { lastCommits: [], ...(root ? {} : { noCheckout: true as const }) } : {}),
    };
  }

  if (unreadable) {
    return {
      branch: null,
      unpushed: [],
      dirty: [],
      ...(input.lastCommits ? { lastCommits: [] } : {}),
      unreadDirty: [root],
      unreadUnpushed: [...new Set(found.map((b) => b.name))],
    };
  }
  // Only a branch origin has: the new machine starts from origin's copy, and a branch never pushed (one with no commits
  // of its own yet) isn't there to start from. With none, the window starts from the default branch.
  let branch: string | null = null;
  for (const name of new Set(candidates)) {
    if (name.startsWith("-")) continue;
    const onOrigin = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`], root);
    if (onOrigin.code === 0) {
      branch = name;
      break;
    }
  }

  const names = new Set(found.map((b) => b.name));
  // By the real path, keeping the first spelling: a session's cwd and a run's recorded worktree may name one folder two
  // ways (Windows' short 8.3 names, slashes), and it would be counted twice.
  // The project's own checkout only below, while it is on one of the task's branches: a thread or session that once
  // worked there doesn't make whatever it holds now the task's.
  const byReal = new Map<string, string>();
  const ownCheckout = canonicalPath(root);
  const paths = {
    add(path: string, checkout = false) {
      const real = path === root ? ownCheckout : folders.real(path);
      if (real === ownCheckout && !checkout) return;
      if (!byReal.has(real)) byReal.set(real, path);
    },
    [Symbol.iterator]: () => byReal.values(),
  };
  await folders.look([...worktrees.map((w) => w.path), ...(input.worktrees ?? [])]);
  for (const b of found) if (b.worktreePath) paths.add(b.worktreePath);
  for (const path of input.worktrees ?? []) paths.add(path);
  // The branch a folder has checked out: the worktree list's word for a worktree it names (it reads a repository with
  // no commits yet too), else HEAD's. Null for a detached HEAD; undefined when git couldn't say.
  const listed = new Map(worktrees.map((w) => [folders.real(w.path), w.branch]));
  const branchAt = async (path: string): Promise<string | null | undefined> => {
    const real = path === root ? ownCheckout : folders.real(path);
    if (listed.has(real)) return listed.get(real);
    const head = await git(["rev-parse", "--abbrev-ref", "HEAD"], path);
    if (head.code !== 0) return undefined;
    return head.stdout.trim() === "HEAD" ? null : head.stdout.trim();
  };
  // The project's own checkout, while it has one of the task's branches checked out (a session in This checkout).
  const rootBranch = await branchAt(root);
  if (rootBranch && names.has(rootBranch)) paths.add(root, true);

  const dirty: TaskCodeState["dirty"] = [];
  // What git failed to read is unknown, never clean: a hand-over judged on it would leave work behind.
  const unreadDirty: string[] = [];
  // Which branch the checkout has out is unknown: it may be one of the task's, with changes.
  if (rootBranch === undefined) unreadDirty.push(root);
  const unreadUnpushed: string[] = [];
  for (const path of paths) {
    if (path !== root && !(await folders.opens(path))) {
      // On a drive that doesn't answer: what it holds is unknown, though the worktree list may say its branch.
      const checkedOut = listed.get(folders.real(path));
      if (checkedOut) names.add(checkedOut);
      else unreadUnpushed.push(`the branch checked out in ${path}`);
      unreadDirty.push(path);
      continue;
    }
    // A worktree already removed holds nothing.
    if (!existsSync(path)) continue;
    const onBranch = await branchAt(path);
    if (onBranch) names.add(onBranch);
    // Its branch may hold commits origin hasn't, and nothing here can name it to count them.
    if (onBranch === undefined) unreadUnpushed.push(`the branch checked out in ${path}`);
    const status = await git(["status", "--porcelain"], path);
    if (status.code !== 0) {
      unreadDirty.push(path);
      continue;
    }
    const files = status.stdout.split("\n").filter((line) => line.trim()).length;
    if (files > 0) dirty.push({ path, branch: onBranch ?? null, files });
  }

  const unpushed: TaskCodeState["unpushed"] = [];
  const lastCommits: NonNullable<TaskCodeState["lastCommits"]> = [];
  for (const name of names) {
    if (name === defaultBranch || name.startsWith("-")) continue;
    const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`], root);
    // 1 is `--quiet`'s "no such branch here"; anything else is git failing to say.
    if (exists.code === 1) continue;
    if (exists.code !== 0) {
      unreadUnpushed.push(name);
      continue;
    }
    const count = await git(["rev-list", "--count", `refs/heads/${name}`, "--not", "--remotes=origin"], root);
    const printed = count.stdout.trim();
    if (count.code !== 0 || !/^\d+$/.test(printed)) unreadUnpushed.push(name);
    else if (Number(printed) > 0) unpushed.push({ branch: name, commits: Number(printed) });
    if (!input.lastCommits) continue;
    const last = await git(["log", "-1", "--format=%cI%x00%s", `refs/heads/${name}`, "--"], root);
    const [at, subject] = last.stdout.trim().split("\0");
    if (last.code === 0 && at && subject !== undefined) lastCommits.push({ branch: name, at, subject });
  }
  return {
    branch,
    unpushed,
    dirty,
    ...(input.lastCommits ? { lastCommits } : {}),
    ...(unreadDirty.length ? { unreadDirty } : {}),
    ...(unreadUnpushed.length ? { unreadUnpushed } : {}),
  };
}

/** The refusal's words for what is left at `where` ("Engine", "this machine"); null when nothing is. */
export function codeStateRefusal(
  state: TaskCodeState,
  where: string,
): { reason: "unpushed" | "dirty"; headline: string; detail: string } | null {
  const commits = state.unpushed.reduce((sum, b) => sum + b.commits, 0);
  if (commits > 0) {
    const branches = state.unpushed.map((b) => b.branch);
    return {
      reason: "unpushed",
      headline: `${commits} commit${commits === 1 ? "" : "s"} on ${where} ${commits === 1 ? "isn't" : "aren't"} pushed.`,
      detail: `Push ${branches.join(", ")} there first, then start again.`,
    };
  }
  const unpushedUnknown = state.unreadUnpushed ?? [];
  if (unpushedUnknown.length > 0) {
    const one = unpushedUnknown.length === 1;
    return {
      reason: "unpushed",
      headline: `${where === "this machine" ? "This machine" : where} couldn't say whether ${unpushedUnknown.join(", ")} ${one ? "is" : "are"} pushed.`,
      detail: `Check ${one ? "it" : "them"} there with git and push what isn't, then start again.`,
    };
  }
  if (state.dirty.length > 0) {
    const first = state.dirty[0]!;
    const files = state.dirty.reduce((sum, d) => sum + d.files, 0);
    return {
      reason: "dirty",
      headline: `${where === "this machine" ? "This machine" : where} has uncommitted changes${first.branch ? ` on ${first.branch}` : ""}.`,
      detail: `${files} file${files === 1 ? "" : "s"} changed in ${first.path}${state.dirty.length > 1 ? ` and ${state.dirty.length - 1} more` : ""}: commit and push them first, then start again.`,
    };
  }
  const dirtyUnknown = state.unreadDirty ?? [];
  if (dirtyUnknown.length > 0) {
    return {
      reason: "dirty",
      headline: `${where === "this machine" ? "This machine" : where} couldn't say whether ${dirtyUnknown[0]} has uncommitted changes.`,
      detail: `Check it there with git${dirtyUnknown.length > 1 ? ` (and ${dirtyUnknown.length - 1} more)` : ""}, commit and push what is left, then start again.`,
    };
  }
  return null;
}
