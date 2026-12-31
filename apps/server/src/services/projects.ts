import {
  editChecklist,
  normalizeWorkspaceKey,
  overrideValue,
  proposeChecks,
  withLastVerify,
  originAddressOf,
  repositoryAddressOf,
  repositoryName,
  RUN_HERE,
  ANY_MACHINE,
  isPickedByBoard,
  machineListOf,
  machineListText,
  machineListValue,
  type MachineList,
  workspaceBasename,
  type MachineProjectState,
  type Project,
  type ProjectOnMachine,
} from "@repo/contracts";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { nowIso } from "../db/database.ts";
import { AppError, needsRunner, notFound } from "../errors.ts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { GIT_LOCATION_VARS } from "../integrations/childEnv.ts";
import { canonicalPath } from "../sail/worktrees.ts";
import { approveDefaultMachine } from "./approvals.ts";
import type { Core, Effects } from "./core.ts";
import { isOwner } from "./requester.ts";
import { assertTargetBranch } from "./targets.ts";
import type { GitTop, ProjectRef, ProjectsService } from "./types.ts";

/** The board itself, in the Logbook. */
const BOARD_ACTOR = "board";

/** True when `key` is `root` or lies inside it (segment-boundary aware). */
export function isWithinWorkspace(key: string, root: string): boolean {
  if (key === root) return true;
  return key.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * The checkout git itself finds from `folder`: its top folder (a linked worktree's own, not its main checkout's), null
 * where git says it is in no repository, or undefined where git can't answer (no git, a repository git refuses to
 * read for its owner, inside a `.git` folder). Asking git rather than walking up by hand keeps every rule of its search
 * (GIT_CEILING_DIRECTORIES, links, `..`, file systems) git's by definition. Variables that would point it at another
 * repository are left out, and its messages are read in English.
 */
function gitTopLevel(path: string): string | null | undefined {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of GIT_LOCATION_VARS) delete env[key];
  // Asked from where the path leads: Git for Windows walks up the working folder as spelled, and a junction into the
  // middle of a checkout spelled through would hide the checkout's `.git` from it.
  const folder = canonicalPath(path);
  try {
    const stdout = execFileSync("git", TOP_LEVEL_ARGS, {
      cwd: folder,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TOP_LEVEL_TIMEOUT_MS,
      windowsHide: true,
    });
    return topIn(stdout);
  } catch (error) {
    // No git here at all: the `.git` folders and files git would look for are all there is to go by.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return dotGitAbove(folder);
    // Only git's search coming up empty. `not a git repository: <gitdir>` is a `.git` file pointing at a gitdir that
    // is gone (a broken linked worktree): a checkout git can't read, not a plain folder.
    const stderr = (error as { stderr?: string }).stderr ?? "";
    return GIT_FOUND_NONE.test(stderr) ? null : undefined;
  }
}

const TOP_LEVEL_ARGS = ["rev-parse", "--show-toplevel"];

/** The folder git printed. */
function topIn(stdout: string): string | undefined {
  // Only git's line ending: a space, or even a carriage return, ending a folder's name is part of it off Windows.
  const top = stdout.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
  // Git for Windows answers with forward slashes.
  return top ? resolve(top) : undefined;
}

/**
 * What `gitTopLevel` says, asked without holding the thread meanwhile, for `checkoutRootOf` and `ProjectRef.gitTop`.
 * Once `signal` aborts, git is stopped and this rejects as `runGit` does.
 */
export async function askGitTop(path: string, runGit: RunGit, signal?: AbortSignal): Promise<GitTop> {
  // Not there: nothing to ask, as nothing that takes the answer looks at it.
  if (!existsSync(path)) return { top: undefined };
  const folder = canonicalPath(path);
  // A variable set to undefined is left out of a process's environment.
  const unset = Object.fromEntries(GIT_LOCATION_VARS.map((key) => [key, undefined])) as unknown as Record<
    string,
    string
  >;
  try {
    const { code, stdout, stderr } = await runGit(TOP_LEVEL_ARGS, folder, { ...unset, LC_ALL: "C" }, signal);
    if (code === 0) return { top: topIn(stdout) };
    return { top: GIT_FOUND_NONE.test(stderr) ? null : undefined };
  } catch (error) {
    if (signal?.aborted) throw error;
    const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
    return { top: cause?.code === "ENOENT" ? dotGitAbove(folder) : undefined };
  }
}

/** Git's answer where its search up from the folder finds no repository, to the root or to a ceiling or mount point. */
const GIT_FOUND_NONE = /^fatal: not a git repository \(or any (of the )?parent/m;

/**
 * Where git isn't installed: the nearest folder from `folder` up holding a `.git`, or null. Rough (no ceilings), but no
 * worktree can be made there anyway, so it only has to keep a checkout from being taken for a plain folder.
 */
function dotGitAbove(folder: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

const GIT_TOP_LEVEL_TIMEOUT_MS = 10_000;

/**
 * The checkout git finds for `path`, spelled as the caller reached it: git names it by its real path, links resolved,
 * while projects are keyed by the folder as written, so an agent working through a link (`~/code` leading to
 * `/mnt/data/code`) keeps the key it was given. The nearest folder above `path` that leads to git's answer is it; when
 * none does (a link into the middle of a checkout), git's own path. Null or undefined as `gitTopLevel` says.
 */
function checkoutOf(path: string, found?: GitTop): string | null | undefined {
  const { top } = found ?? { top: gitTopLevel(path) };
  if (!top) return top;
  const real = canonicalPath(top);
  // Windows paths ignore case (`c:\users` is `C:\Users`).
  const same =
    process.platform === "win32"
      ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
      : (a: string, b: string) => a === b;
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    if (same(canonicalPath(dir), real)) return dir;
    if (dirname(dir) === dir) return top;
  }
}

/**
 * The enclosing git repository root of `path` as git finds it (a linked worktree's own root), or `path` itself when it
 * isn't inside a repository, doesn't exist on this machine or git can't say. Agents often work in a subfolder;
 * auto-created projects should be the whole repo.
 */
export function repositoryRootOf(path: string): string {
  if (!existsSync(path)) return path;
  return checkoutOf(path) ?? plainFolderAt(path);
}

/** A folder in no checkout, as a project is keyed by: as named, unless a `.` or `..` in it says only where it leads. */
const plainFolderAt = (path: string): string => withoutDotSegments(path);

/**
 * `path` with its `.` and `..` segments taken out as this computer reads it, kept as spelled (a link stays a link) when
 * that leads to the same folder, else where it leads: `..` after a link names the link target's parent, which only the
 * file system knows. A path with none, or that isn't here, is returned as it is.
 */
function withoutDotSegments(path: string): string {
  const platform = thisComputerFor(path).platform;
  if (!hasDotSegment(path, platform) || !existsSync(path)) return path;
  const separator = platform === "win32" ? /[\\/]/ : /\//;
  const joiner = platform === "win32" && !path.includes("/") ? "\\" : "/";
  const kept: string[] = [];
  for (const part of path.split(separator)) {
    if (part === ".") continue;
    // Never above the root, or past a leading `..` of a relative path.
    if (part === ".." && kept.length > 1 && kept.at(-1) !== "..") kept.pop();
    else if (part !== "..") kept.push(part);
  }
  const spelled = kept.join(joiner) || joiner;
  const real = canonicalPath(path);
  return existsSync(spelled) && canonicalPath(spelled) === real ? spelled : real;
}

/**
 * Whether `path` is an existing folder git finds no repository for: none in it or any folder above it. A project rooted
 * in a subfolder of a checkout (`<repo>/apps/web`) is in one, so Sail and sessions make worktrees of that repository.
 * Judged where the path leads, as git sees it from there: a link into a checkout, or `alias/..` that leads to one, is
 * in it. Where git can't answer, the folder isn't called plain: a run then asks git for a worktree, which says why.
 */
export function isPlainFolder(path: string): boolean {
  if (!existsSync(path)) return false;
  return gitTopLevel(path) === null;
}

/** Where a path inside a linked git worktree sits: the worktree's root, the main checkout's, and the same path there. */
export interface WorktreeLocation {
  worktree: string;
  main: string;
  path: string;
}

/**
 * When `path` lies inside a linked git worktree (`git worktree add`, T3 Code, Claude Code), where it is and the
 * same relative path in the repository's main checkout; otherwise null. Git finds the checkout; its files say whether
 * that is a linked worktree. Submodules (no `commondir`), worktrees of bare repositories and anything unreadable are
 * not mapped. `found` is git's answer for the path, when it was asked already.
 */
export function mainCheckoutOf(path: string, found?: GitTop): WorktreeLocation | null {
  if (!existsSync(path)) return null;
  const root = checkoutOf(path, found);
  return root ? worktreeAt(path, root) : null;
}

/**
 * The folder a path's project is keyed by: a linked worktree's main checkout, else the checkout git finds, else the
 * path itself (see `mainCheckoutOf`, `repositoryRootOf`). One git call where those two would make two,
 * and none with `found`, git's answer for the path.
 */
export function checkoutRootOf(path: string, found?: GitTop): string {
  if (!existsSync(path)) return path;
  const root = checkoutOf(path, found);
  if (!root) return plainFolderAt(path);
  return worktreeAt(path, root)?.main ?? root;
}

/**
 * `mainCheckoutOf` for `path` in the checkout git found at `root` (spelled as `path` reached it, or git's real path), by
 * reading that checkout's `.git`.
 */
function worktreeAt(path: string, root: string): WorktreeLocation | null {
  try {
    // Read by where they lead: a relative `gitdir` is the real worktree's, and a link into the middle of the worktree
    // has a spelling that doesn't descend from `root`.
    const realRoot = canonicalPath(root);
    const dotGit = resolve(realRoot, ".git");
    // A directory is a main checkout (or a plain repo): nothing to map.
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!gitdir) return null;
    const adminDir = resolve(realRoot, gitdir);
    const commondirFile = resolve(adminDir, "commondir");
    if (!existsSync(commondirFile)) return null;
    const commonDir = resolve(adminDir, readFileSync(commondirFile, "utf8").trim());
    if (basename(commonDir) !== ".git") return null;
    const main = dirname(commonDir);
    if (main === realRoot || !existsSync(main)) return null;
    return { worktree: root, main, path: join(main, relative(realRoot, canonicalPath(path))) };
  } catch {
    return null;
  }
}

/**
 * This computer as `sameFolderOn` and `insideFolderOn` take a machine, for reading `path` by its shape, as its key is
 * read (`normalizeWorkspaceKey`): a drive-letter or `\\server` path the Windows way wherever it is named, a path in
 * backslashes the Windows way on Windows, and a `/`-path as written (by case too), even on Windows, so the two never
 * disagree about which folder it is.
 */
const thisComputerFor = (path: string): { platform: string } => ({
  platform:
    /^([a-zA-Z]:([\\/]|$)|\\\\)/.test(path) ||
    (process.platform === "win32" && (path.startsWith("//") || path.includes("\\")))
      ? "win32"
      : "posix",
});

/**
 * A folder an agent names, exactly as named, or undefined for none. Nothing is trimmed: off Windows a space or a line
 * break ending a name is part of it (`/srv/repo ` is not `/srv/repo`), and a sloppy spelling is refused further on
 * rather than taken for its sibling.
 */
const spelledPath = (path: string | undefined): string | undefined => (path?.trim() ? path : undefined);

/**
 * Whether `path` has a `.` or `..` segment, which only the file system it is on can say where it leads. Split as its
 * machine splits paths: off Windows a backslash is part of a name (`repo\..\notes` is one folder's name), on Windows
 * either slash separates, and a machine that can't say (removed, or not reported yet) is read both ways, the strict way.
 */
const hasDotSegment = (path: string, platform: string | null): boolean =>
  path
    .split(platform === null || platform.startsWith("win32") ? /[\\/]/ : /\//)
    .some((part) => part === "." || part === "..");

/** The settings key holding the id of the General project (see `ProjectsService.general`). */
export const GENERAL_PROJECT_KEY = "generalProjectId";

/** A plain word, not the product name, so it reads right whatever the app is called. */
const GENERAL_TITLE = "General";

/** Projects: lanes on the board, optionally bound to a workspace folder. */
/**
 * A machine choice as it is stored (contracts runOn.ts): a connected machine's id, `any` (a cloud board's Any machine),
 * a list of machines, or null for this machine. Throws VALIDATION for a machine the board doesn't have.
 */
export function machineChoice(
  repos: Core["repos"],
  runOn: string | null,
  setUp?: { project: Project; checkout: MachineCheckoutLookup },
): string | null {
  if (runOn === null || runOn === RUN_HERE) return null;
  // A project keyed by a folder on a machine runs there and nowhere else (cortex.md#projects-by-machine-and-folder).
  const fixed = setUp?.project.onMachine;
  if (fixed && runOn !== fixed.machineId) throw folderOnMachine(repos, setUp.project, fixed);
  if (runOn === ANY_MACHINE) {
    if (!repos.inCloud) throw new AppError("VALIDATION", "Any machine is for a board in the cloud; choose a machine");
    return ANY_MACHINE;
  }
  const list = machineListOf(runOn);
  if (list) return listChoice(repos, list, setUp);
  const machine = repos.fleet.get(runOn);
  if (!machine) throw new AppError("VALIDATION", `No connected machine has the id ${runOn}`);
  // Only a machine known to lack the project's folder is refused (ADR 0019): one that can't say yet is left to the
  // hand-over, which asks it then.
  const state = setUp ? setUp.checkout(runOn, setUp.project) : "unknown";
  if (state === "not-set-up") {
    throw new AppError("CONFLICT", `${setUp!.project.title} isn't set up on ${machine.name}: set it up first`, {
      machineId: runOn,
      projectId: setUp!.project.id,
    });
  }
  if (state === "missing") {
    throw new AppError(
      "CONFLICT",
      `${setUp!.project.title}'s folder on ${machine.name} isn't there any more: set it up again first`,
      { machineId: runOn, projectId: setUp!.project.id },
    );
  }
  return runOn;
}

/**
 * A list as it is stored. Only one machine under Only these is that machine. Refused, like a machine, when the project is
 * known not to be set up on any it names: one that is set up, or can't say yet, is enough, as the pick skips the others.
 */
function listChoice(
  repos: Core["repos"],
  list: MachineList,
  setUp?: { project: Project; checkout: MachineCheckoutLookup },
): string {
  if (!repos.inCloud) {
    throw new AppError("VALIDATION", "A list of machines is for a board in the cloud; choose a machine");
  }
  if (list.ids.length === 0) throw new AppError("VALIDATION", "Choose at least one machine");
  for (const id of list.ids) {
    if (!repos.fleet.get(id)) throw new AppError("VALIDATION", `No connected machine has the id ${id}`);
  }
  if (list.mode === "only") {
    if (list.ids.length === 1) return machineChoice(repos, list.ids[0]!, setUp)!;
    const lacks = (id: string) => ["not-set-up", "missing"].includes(setUp!.checkout(id, setUp!.project));
    if (setUp && list.ids.every(lacks)) {
      const names = machineListText(list, repos.fleet.all(), { full: true });
      throw new AppError(
        "CONFLICT",
        `${setUp.project.title} isn't set up on ${names}: set it up on one of them first`,
        {
          projectId: setUp.project.id,
        },
      );
    }
  }
  return machineListValue(list.mode, list.ids);
}

/** The name of the machine a project's folder is on, or that it was on, for a removed one. */
export const onMachineName = (repos: Core["repos"], onMachine: ProjectOnMachine): string =>
  repos.fleet.get(onMachine.machineId)?.name ?? "a machine that was removed";

/** The refusal for choosing another machine than the one a project's folder is on. */
const folderOnMachine = (repos: Core["repos"], project: Project, onMachine: ProjectOnMachine): AppError =>
  new AppError(
    "CONFLICT",
    `${project.title} is the folder ${onMachine.folder} on ${onMachineName(repos, onMachine)}, so its tasks run there only`,
    { projectId: project.id, machineId: onMachine.machineId },
  );

/**
 * A project's checkout on a machine as the machine last reported it (ADR 0019); `unknown` when it can't say (not
 * reached since the board started, an older runner, a board's own runner, a project with no repository).
 */
export type MachineCheckoutLookup = (machineId: string, project: Project) => MachineProjectState;

const unknownCheckout: MachineCheckoutLookup = () => "unknown";

export function createProjectsService(
  core: Core,
  hooks: {
    /** Works an epic's status out again (tasks.ts syncEpicStatus, which can't be imported here: it would be a cycle). */
    syncEpic: (epicId: string, actor: string, fx: Effects) => void;
    onUnarchived?: (projectId: string) => void;
    onTasksDeleted?: (taskIds: readonly string[]) => void;
    checkout?: MachineCheckoutLookup;
    /** In the cloud: the repository is a project's key, and no folder is named or read. */
    byRepository?: boolean;
  },
): ProjectsService {
  const { repos } = core;

  const get = (id: string): Project => {
    const project = repos.projects.get(id);
    if (!project) throw notFound("Project", id);
    return project;
  };

  /**
   * Where a project runs: its own choice, or with none (or one that has left the board) the only connected machine.
   * Saved as the project's choice, so a second machine joining moves nothing (fleet.md#choosing-the-machine). A
   * project with no repository has nothing to clone there, and one keyed by a folder has its machine.
   */
  const runOnOf = (project: Project): string | null => {
    const chosen = project.runOn ?? null;
    if (!repos.inCloud || !project.repository || project.onMachine || isPickedByBoard(chosen)) return chosen;
    const machines = repos.fleet.all();
    if (chosen && machines.some((m) => m.id === chosen)) return chosen;
    return machines.length === 1 ? machines[0]!.id : chosen;
  };
  /**
   * A project's tasks not started yet follow its machine: their cards say when they have none to start on, and the
   * machine is part of what the owner approved (approvals.ts), which `approve` carries over.
   */
  const machineChanged = (fx: Effects, id: string, before: string | null, approve: boolean): void => {
    for (const status of ["backlog", "planned"] as const) {
      for (const task of repos.tasks.list({ projectId: id, status, includeArchived: true })) fx.task(task.id);
    }
    if (approve) approveDefaultMachine(repos, id, before);
  };

  // Projects being moved to another board (ADR 0040), with why: nothing else changes them or their tasks meanwhile.
  // Their tasks as they were when locked too, the trash's included: a task taken out of the project, deleted or purged
  // has a project other than the locked one by the time the write ends, or none.
  const locked = new Map<string, { why: string; tasks: ReadonlySet<string> }>();
  // Tasks being moved without their projects (ADR 0059), by the move: only they are kept from changing.
  const lockedTasks = new Map<string, { why: string; tasks: ReadonlySet<string> }>();
  const taskLock = (id: string): string | null => {
    for (const lock of [...locked.values(), ...lockedTasks.values()]) if (lock.tasks.has(id)) return lock.why;
    return null;
  };
  /**
   * Why the project can't move, be keyed anew or change its machine by itself: it is being moved, or tasks of it are. The
   * rest of the project is as usable as ever.
   */
  const lockOn = (projectId: string): string | null => {
    const own = locked.get(projectId);
    if (own) return own.why;
    for (const lock of lockedTasks.values()) {
      if (repos.tasks.idsForProject(projectId).some((id) => lock.tasks.has(id))) return lock.why;
    }
    return null;
  };
  core.beforeCommit((marks) => {
    if (locked.size === 0 && lockedTasks.size === 0) return;
    const projects = new Set(marks.projects);
    for (const id of marks.tasks) {
      const task = repos.tasks.getAny(id);
      if (task) projects.add(task.projectId);
    }
    for (const id of projects) {
      const lock = locked.get(id);
      if (lock) throw new AppError("CONFLICT", lock.why);
    }
    for (const lock of [...locked.values(), ...lockedTasks.values()]) {
      if ([...marks.tasks, ...marks.deletedTasks].some((id) => lock.tasks.has(id))) {
        throw new AppError("CONFLICT", lock.why);
      }
    }
  });

  const assertKeyFree = (key: string | null, selfId?: string) => {
    if (!key) return;
    const existing = repos.projects.byKey(key);
    if (existing && existing.id !== selfId) {
      throw new AppError("CONFLICT", `A project already uses this workspace: ${existing.title}`, {
        projectId: existing.id,
      });
    }
  };

  /** The address a caller gave, as it is stored. */
  const addressOf = (value: string): string => {
    const address = repositoryAddressOf(value);
    if (address) return address;
    throw new AppError(
      "VALIDATION",
      `"${value}" isn't a repository address: pass its git remote (git remote get-url origin) or github.com/owner/repo`,
    );
  };

  /**
   * The project has another repository, or the same one under a new name, which the board can't tell apart: the epic
   * branches it made were made in the old one, and one of that name in the new may be somebody else's. So they count as
   * branches that existed already, with none of what the board does to its own. A finished epic stays Done: its pull
   * request is of the old address.
   */
  const disownEpicBranches = (projectId: string, fx: Effects): void => {
    for (const epic of repos.tasks.list({ projectId, includeArchived: true })) {
      if (epic.kind !== "epic" || epic.delivery !== "integration" || !epic.integrationBranch) continue;
      const finished = epic.status === "done" && epic.resolution === null;
      const next = {
        ...epic,
        integrationBranchAdopted: true,
        integrationMergedAt: epic.integrationMergedAt ?? (finished ? nowIso() : null),
      };
      if (epic.integrationBranchAdopted && next.integrationMergedAt === epic.integrationMergedAt) continue;
      repos.tasks.update(next);
      fx.task(epic.id);
      for (const child of repos.tasks.childrenOf([epic.id])) fx.task(child.id);
    }
  };

  /**
   * After the project's repository changed. Only its pull requests say when an epic's branch that existed already has
   * merged (summaries.ts epicMergeOf), so one read while the project had no address counts once it has it back, and
   * nothing else may ever look at that epic again.
   */
  const syncEpicsByRepository = (projectId: string, fx: Effects): void => {
    for (const epic of repos.tasks.list({ projectId })) {
      if (epic.kind === "epic" && epic.integrationBranchAdopted) hooks.syncEpic(epic.id, BOARD_ACTOR, fx);
    }
  };

  const assertRepositoryFree = (address: string | null, selfId?: string) => {
    if (!address || !hooks.byRepository) return;
    const existing = repos.projects.byRepository(address).find((p) => p.id !== selfId);
    if (existing) {
      throw new AppError("CONFLICT", `A project already uses this repository: ${existing.title}`, {
        projectId: existing.id,
      });
    }
  };

  /** The one project of a repository, the active ones first; null for none. Several are the caller's to tell apart. */
  const matchRepository = (address: string): Project | null => {
    const all = repos.projects.byRepository(address);
    const active = all.filter((p) => !p.archivedAt);
    const matches = active.length > 0 ? active : all;
    if (matches.length > 1) {
      const which = matches.map((p) => `${p.title} (${p.id})`).join(", ");
      throw new AppError("VALIDATION", `Several projects are of ${address}: pass the projectId of one of ${which}`);
    }
    return matches[0] ?? null;
  };

  /**
   * The project keyed by a folder on `machineId` that holds `path` (the deepest, for nested ones), archived ones too;
   * with `exact`, only one keyed by that very folder.
   */
  const matchOnMachine = (machineId: string, path: string, exact = false): Project | undefined => {
    const key = normalizeWorkspaceKey(path);
    return repos.projects
      .onMachine(machineId)
      .map((p) => ({ p, folder: normalizeWorkspaceKey(p.onMachine!.folder) }))
      .filter(({ folder }) => (exact ? key === folder : isWithinWorkspace(key, folder)))
      .sort((a, b) => b.folder.length - a.folder.length)[0]?.p;
  };

  /**
   * A folder's spelling as `machine`'s file system reads it: on Windows whatever its case and slashes; elsewhere only as
   * written, but for doubled and trailing slashes, since a backslash or a space is part of a name. A leading `//` is
   * kept: POSIX leaves what it names to the system. A machine that was removed can't say what it runs, so its folders
   * are read the strict way, as written.
   */
  const spelledOn = (machine: { platform: string | null } | null, path: string): string => {
    if (machine?.platform?.startsWith("win32")) {
      // Either slash and any case, as Windows reads them, but nothing trimmed (the key trims): a name may end in a
      // character such as a no-break space, which makes another folder.
      const slashed = path.replace(/\\/g, "/").replace(/(?<!^)\/{2,}/g, "/");
      const bare = slashed.length > 1 && !/^[a-zA-Z]:\/$/.test(slashed) ? slashed.replace(/\/+$/, "") : slashed;
      return bare.toLowerCase();
    }
    const head = /^\/\/(?!\/)/.test(path) ? "/" : "";
    const body = path.slice(head.length).replace(/\/{2,}/g, "/");
    return head + (body.length > 1 ? body.replace(/\/$/, "") : body);
  };

  /** Whether two spellings name one folder on `machine` (see `spelledOn`). */
  const sameFolderOn = (machine: { platform: string | null } | null, a: string, b: string): boolean =>
    !hasDotSegment(a, machine?.platform ?? null) &&
    !hasDotSegment(b, machine?.platform ?? null) &&
    spelledOn(machine, a) === spelledOn(machine, b);

  /** Whether `path` is `folder` or lies inside it on `machine` (see `spelledOn`). */
  const insideFolderOn = (machine: { platform: string | null } | null, folder: string, path: string): boolean =>
    !hasDotSegment(folder, machine?.platform ?? null) &&
    !hasDotSegment(path, machine?.platform ?? null) &&
    isWithinWorkspace(spelledOn(machine, path), spelledOn(machine, folder));

  /**
   * The project keyed by a folder on `machineId` that holds `path` as that machine reads folders (the deepest), archived
   * ones too. Chosen by the machine's spelling, not the trimmed key: `/srv/repo /apps` is in `/srv/repo ` and not in
   * `/srv/repo`, and `/srv/repo\inside` in neither off Windows.
   */
  const holderOnMachine = (machineId: string, path: string): Project | undefined => {
    const machine = repos.fleet.get(machineId) ?? null;
    return repos.projects
      .onMachine(machineId)
      .filter((p) => insideFolderOn(machine, p.onMachine!.folder, path))
      .sort(
        (a, b) => spelledOn(machine, b.onMachine!.folder).length - spelledOn(machine, a.onMachine!.folder).length,
      )[0];
  };

  /** `holderOnMachine` for a folder on this computer: the project whose folder holds `path`, the deepest. */
  const holderHere = (path: string): Project | undefined => {
    const here = thisComputerFor(path);
    return repos.projects
      .withWorkspace()
      .filter((p) => insideFolderOn(here, p.workspaceRoot!, path))
      .sort((a, b) => spelledOn(here, b.workspaceRoot!).length - spelledOn(here, a.workspaceRoot!).length)[0];
  };

  /**
   * The project keyed by `path` itself on `machineId`, archived ones too, only where the machine reads its folder as
   * that path: the looser key alone (`a\b` as `a/b`) would bring back or change a lookalike's project.
   */
  const ownFolderOn = (machineId: string, path: string): Project | undefined => {
    const project = matchOnMachine(machineId, path, true);
    const machine = repos.fleet.get(machineId) ?? null;
    return project && sameFolderOn(machine, project.onMachine!.folder, path) ? project : undefined;
  };

  /**
   * Refuses a folder a project can't be keyed by on its machine: one that isn't a full path as either kind of machine
   * writes one (`/srv/app`, `C:\app`, `\\server\share`), or has a `.` or `..` in it, which only its machine can say where
   * it leads and which the folder comparisons never take for any folder.
   */
  const assertMachineFolder = (onMachine: ProjectOnMachine) => {
    if (!/^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(onMachine.folder)) {
      throw new AppError("VALIDATION", `${JSON.stringify(onMachine.folder)} isn't a folder's full path on its machine`);
    }
    if (hasDotSegment(onMachine.folder, repos.fleet.get(onMachine.machineId)?.platform ?? null)) {
      throw new AppError(
        "VALIDATION",
        `${onMachine.folder} has a . or .. in it: name the folder it leads to on its machine`,
      );
    }
  };

  /** Checks a machine and folder a project is to be keyed by: a machine of this board's, and no other project's. */
  const assertOnMachineFree = (onMachine: ProjectOnMachine, selfId?: string) => {
    const machine = repos.fleet.get(onMachine.machineId);
    if (!machine) throw new AppError("VALIDATION", `No connected machine has the id ${onMachine.machineId}`);
    const existing = matchOnMachine(onMachine.machineId, onMachine.folder, true);
    if (existing && existing.id !== selfId) {
      throw new AppError(
        "CONFLICT",
        `A project already uses ${onMachine.folder} on ${machine.name}: ${existing.title}`,
        {
          projectId: existing.id,
        },
      );
    }
  };

  const storedGeneralId = (): string | null => {
    const id = repos.settings.all().get(GENERAL_PROJECT_KEY);
    return typeof id === "string" ? id : null;
  };

  /**
   * Where a new lane goes: the end, except that the General lane stays last while it is still there, so projects
   * added later don't push it into the middle. A user who moved it keeps it wherever they put it.
   */
  const nextPosition = (): string => {
    const last = repos.projects.lastPosition();
    const generalId = storedGeneralId();
    const general = generalId ? repos.projects.get(generalId) : null;
    if (general && general.position === last) {
      return generateKeyBetween(repos.projects.positionBefore(general.position), general.position);
    }
    return generateKeyBetween(last, null);
  };

  /**
   * The project `ref` names, or null for an unknown path when `writing` (the caller creates it); a read throws
   * NOT_FOUND instead. Inside a linked worktree the same path in the main checkout is matched, unless a project is
   * bound to the worktree itself (or a folder in it). A plain match of the worktree path isn't enough: a worktree
   * inside the main repo (Claude Code's `.claude/worktrees/`) lies in the repo's root project, which would hide
   * a deeper project such as `<main>/apps/web`.
   */
  function find(ref: ProjectRef, writing: true): Project | null;
  function find(ref: ProjectRef, writing: false): Project;
  function find(ref: ProjectRef, writing: boolean): Project | null {
    const path = spelledPath(ref.workspacePath);
    if (ref.projectId) {
      const project = get(ref.projectId);
      // A folder a machine maps to the project, sent with the remote it has gained.
      if (hooks.byRepository && path && ref.origin && ref.machineId) noticeRemote(ref.machineId, path, ref.origin);
      return project;
    }
    const repository = ref.repository?.trim();
    if (!path && !repository) {
      throw new AppError("VALIDATION", "Provide projectId, workspacePath or repository to identify the project");
    }
    if (hooks.byRepository && !repository) {
      // A folder is a project's key here only with the machine it is on, which only that machine's runner can say.
      if (path && ref.machineId) {
        // Only a project whose folder holds the path as its machine reads it: otherwise `create` makes the folder's own
        // project, or refuses one it can't tell apart.
        const match = holderOnMachine(ref.machineId, path);
        if (match) return writing && match.archivedAt ? service.update(match.id, { archived: false }) : match;
        if (!writing) throw notFound("Project for folder", path);
        return null;
      }
      const refusal = needsRunner("Finding a project by its folder");
      throw new AppError(
        refusal.code,
        `${refusal.message} Pass repository, the address of its git remote (git remote get-url origin), or projectId. ` +
          "A folder with no git remote is named by the machine it is on: call through the board's server on that machine.",
      );
    }
    if (hooks.byRepository && path && ref.origin && ref.machineId) noticeRemote(ref.machineId, path, ref.origin);
    // A path says more than a repository, which several folders can share. One the board doesn't know may still be a
    // checkout of a repository it does.
    // In the cloud, a folder that has a git remote by now is still the project it was keyed as, until that project is
    // keyed by the remote: never a second project for the same folder.
    const match =
      (path && !hooks.byRepository ? matchPath(path, ref.gitTop) : null) ??
      (repository ? matchRepository(addressOf(repository)) : null) ??
      (hooks.byRepository && path && ref.machineId ? ownFolderOn(ref.machineId, path) : null);
    if (match) {
      // Writing tools bring an archived lane back rather than silently filing into a hidden one.
      if (writing && match.archivedAt) return service.update(match.id, { archived: false });
      return match;
    }
    if (!writing) throw notFound(path ? "Project for workspace" : "Project for repository", (path || repository)!);
    return null;
  }

  /**
   * A folder project's folder is its machine's row of the map of folders too (project_folders), from when it is set
   * until that machine reports it: its only one, as its work runs nowhere else.
   */
  const keepKeyFolder = (before: Project | null, after: Project) => {
    const key = after.onMachine;
    if (!key) return;
    const was = before?.onMachine;
    if (was?.machineId === key.machineId && normalizeWorkspaceKey(was.folder) === normalizeWorkspaceKey(key.folder)) {
      if ((was.remote ?? null) !== (key.remote ?? null)) {
        repos.projectFolders.setRemote(after.id, key.machineId, key.remote ?? null);
      }
      return;
    }
    repos.projectFolders.keepOnly(after.id, key.machineId);
    // A machine removed since keeps the key, saying which machine it was, and has no place in the map.
    if (!repos.fleet.get(key.machineId)) return;
    repos.projectFolders.put({
      projectId: after.id,
      machineId: key.machineId,
      path: key.folder,
      remote: key.remote ?? null,
      state: "ready",
      seenAt: null,
    });
  };

  /**
   * In the cloud: a call `machineId` passed on, or its status, names a repository for a folder that is a project's key
   * there, so that folder has gained a git remote. It is kept on the project, which is then keyed by it
   * (cortex.md#projects-by-machine-and-folder). Null, from its status, forgets one the folder no longer has. A project
   * being moved is left alone: nothing changes it meanwhile.
   */
  function noticeRemote(machineId: string, path: string, origin: string | null) {
    const address = origin === null ? null : originAddressOf(origin);
    // An origin that names no repository says nothing by itself: a call's may be rewritten (`insteadOf`) to a path.
    if (origin !== null && address === null) return;
    const project = ownFolderOn(machineId, path);
    if (!project?.onMachine || (project.onMachine.remote ?? null) === address || lockOn(project.id)) return;
    const onMachine = { ...project.onMachine, remote: address };
    try {
      core.write((fx) => {
        const next = { ...project, onMachine, updatedAt: nowIso() };
        repos.projects.update(next);
        keepKeyFolder(project, next);
        fx.project(project.id);
      });
    } catch (error) {
      // Only a note for the owner: a board that can't be changed (archived, moved away) still answers the call.
      if (!(error instanceof AppError && error.code === "CONFLICT")) throw error;
    }
  }

  /**
   * The project for a folder on this computer. Only one whose folder holds the path as this computer reads folders
   * (`holderHere`): the key's looser reading (`repo ` as `repo`, `a\b` as `a/b` off Windows) would hand it a
   * lookalike's project, and bring that back from the archive.
   */
  function matchPath(named: string, gitTop?: GitTop): Project | undefined {
    // `.` and `..` are taken out where that names the same folder, else the path is matched where it leads:
    // `<worktree>/./apps` is the worktree's, and `<link>/./apps` its link's project.
    const path = withoutDotSegments(named);
    const literal = holderHere(path);
    const location = mainCheckoutOf(path, gitTop);
    const boundToWorktree =
      literal && location && isWithinWorkspace(literal.workspaceKey!, normalizeWorkspaceKey(location.worktree));
    const found = location && !boundToWorktree ? (holderHere(location.path) ?? literal) : literal;
    if (found || location || !existsSync(path)) return found;
    // A link into the middle of a checkout has no folder in its spelling that the project made for it is keyed by
    // (`checkoutOf` falls back to git's real path), nor has `..` after a link: where it leads is looked up too.
    return holderHere(canonicalPath(path));
  }

  const service: ProjectsService = {
    list: (opts) => repos.projects.list(opts?.includeArchived ?? false),
    get,
    lockForMove(id, why) {
      if (why === null) locked.delete(id);
      else locked.set(id, { why, tasks: new Set(repos.tasks.idsForProject(id)) });
    },
    lockedForMove: lockOn,
    movingAway: (id) => locked.has(id),
    lockTasksForMove(moveId, taskIds, why) {
      if (why === null) lockedTasks.delete(moveId);
      else lockedTasks.set(moveId, { why, tasks: new Set(taskIds) });
    },
    taskLockedForMove: taskLock,

    general() {
      return core.write(() => {
        const id = storedGeneralId();
        const existing = id ? repos.projects.get(id) : null;
        if (existing) return existing.archivedAt ? service.update(existing.id, { archived: false }) : existing;
        // Never stored, or deleted since.
        const created = service.create({ title: GENERAL_TITLE });
        repos.settings.set(GENERAL_PROJECT_KEY, created.id);
        return created;
      });
    },

    findGeneral() {
      const id = storedGeneralId();
      return (id && repos.projects.get(id)) || null;
    },

    ensureGeneral() {
      // Stored once and never checked again: a General the user archived or deleted stays that way.
      if (!storedGeneralId()) service.general();
    },

    knows(ref) {
      const { projectId, workspacePath, repository } = ref;
      if (projectId) return repos.projects.get(projectId) !== null;
      const path = spelledPath(workspacePath);
      if (path && !hooks.byRepository && matchPath(path)) return true;
      if (path && hooks.byRepository && ref.machineId && holderOnMachine(ref.machineId, path)) return true;
      const address = repository?.trim() ? repositoryAddressOf(repository.trim()) : null;
      return address !== null && repos.projects.byRepository(address).length > 0;
    },

    resolve(ref, opts) {
      return opts?.autoCreate ? service.resolveOrCreate(ref).project : find(ref, false);
    },

    resolveOrCreate(ref) {
      const found = find(ref, true);
      if (found) return { project: found, created: false };
      const repository = ref.repository?.trim() ? { repository: ref.repository } : {};
      const path = spelledPath(ref.workspacePath);
      if (hooks.byRepository && path && ref.machineId && !ref.repository?.trim()) {
        return { project: service.create({ onMachine: { machineId: ref.machineId, folder: path } }), created: true };
      }
      if (!path || hooks.byRepository) return { project: service.create(repository), created: true };
      // Never a lane named after a worktree: the project is the main repo's, however the agent got here.
      // The main checkout's root, not the mapped path: a folder that exists only on the worktree's branch isn't there.
      const project = service.create({
        workspaceRoot: checkoutRootOf(path),
        ...repository,
      });
      return { project, created: true };
    },

    create(input) {
      return core.write((fx) => {
        const workspaceRoot = input.workspaceRoot ?? null;
        if (workspaceRoot && hooks.byRepository) throw needsRunner("Giving a project a folder");
        const repository = input.repository ? addressOf(input.repository) : null;
        const onMachine = input.onMachine ?? null;
        if (onMachine) {
          if (!hooks.byRepository) {
            throw new AppError(
              "VALIDATION",
              "A project here is keyed by its folder on this computer: pass workspaceRoot",
            );
          }
          if (repository) {
            throw new AppError(
              "VALIDATION",
              "A project is keyed by its repository or by a machine and folder, not both",
            );
          }
          assertMachineFolder(onMachine);
          const archived = matchOnMachine(onMachine.machineId, onMachine.folder, true);
          if (archived?.archivedAt) {
            // Found by the looser key (`a\b` as `a/b`), so brought back only when its machine names the same folder.
            // A machine removed since is read the strict way: its folder is brought back only as it was written.
            const machine = repos.fleet.get(onMachine.machineId) ?? null;
            if (!sameFolderOn(machine, archived.onMachine!.folder, onMachine.folder)) {
              throw new AppError(
                "CONFLICT",
                `${onMachine.folder} can't be told apart from ${archived.onMachine!.folder} on ${onMachineName(repos, onMachine)}: choose another folder`,
              );
            }
            return service.update(archived.id, { archived: false });
          }
          assertOnMachineFree(onMachine);
        }
        const title =
          input.title ??
          (workspaceRoot
            ? workspaceBasename(workspaceRoot)
            : repository
              ? repositoryName(repository)
              : onMachine
                ? workspaceBasename(onMachine.folder)
                : null);
        if (!title) throw new AppError("VALIDATION", "A project needs a title, a workspace folder or a repository");
        const workspaceKey = workspaceRoot ? normalizeWorkspaceKey(workspaceRoot) : null;
        // Re-adding an archived project's folder brings that project back instead of conflicting.
        const archived = workspaceKey ? repos.projects.byKey(workspaceKey) : null;
        if (archived?.archivedAt) {
          // Found by the looser key (`repo ` as `repo`, `a\b` as `a/b` off Windows): only the same folder comes back.
          if (
            archived.workspaceRoot &&
            !sameFolderOn(thisComputerFor(workspaceRoot!), archived.workspaceRoot, workspaceRoot!)
          ) {
            throw new AppError(
              "CONFLICT",
              `${workspaceRoot} can't be told apart from ${archived.workspaceRoot}: choose another folder`,
            );
          }
          return service.update(archived.id, { archived: false });
        }
        assertKeyFree(workspaceKey);
        const ofRepository = hooks.byRepository && repository ? matchRepository(repository) : null;
        if (ofRepository?.archivedAt) return service.update(ofRepository.id, { archived: false });
        assertRepositoryFree(repository);
        const now = nowIso();
        const project: Project = {
          id: randomUUID(),
          title,
          workspaceRoot,
          workspaceKey,
          repository,
          onMachine: onMachine && { ...onMachine, remote: null },
          icon: input.icon ?? null,
          t3ProjectId: input.t3ProjectId ?? null,
          reviewSkill: null,
          reviewModel: null,
          planSkill: null,
          // Its folder's machine is where it runs, fixed.
          runOn: onMachine?.machineId ?? null,
          targetBranch: null,
          checklist: null,
          position: nextPosition(),
          collapsed: false,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        project.runOn = runOnOf(project);
        repos.projects.insert(project);
        keepKeyFolder(null, project);
        fx.project(project.id);
        return project;
      });
    },

    followOnlyMachine() {
      const placed = repos.projects
        .list(true)
        // One on its way to another board is that board's to place.
        .filter((project) => lockOn(project.id) === null)
        .map((project) => ({ project, runOn: runOnOf(project) }))
        .filter(({ project, runOn }) => runOn !== (project.runOn ?? null));
      if (placed.length === 0) return;
      core.write((fx) => {
        for (const { project, runOn } of placed) {
          repos.projects.update({ ...project, runOn, updatedAt: nowIso() });
          fx.project(project.id);
          // The owner connected or removed the machine that decided it, so their yes stands.
          machineChanged(fx, project.id, project.runOn ?? null, true);
        }
      });
    },

    machineChoice(projectId, runOn, { notSetUp = false } = {}) {
      const checkout = notSetUp ? unknownCheckout : (hooks.checkout ?? unknownCheckout);
      return machineChoice(repos, runOn, { project: get(projectId), checkout });
    },

    update(id, input) {
      return core.write((fx) => {
        const current = get(id);
        const next: Project = { ...current, updatedAt: nowIso() };
        if (input.title !== undefined) next.title = input.title;
        if (input.workspaceRoot !== undefined) {
          if (input.workspaceRoot && hooks.byRepository) throw needsRunner("Giving a project a folder");
          next.workspaceRoot = input.workspaceRoot;
          next.workspaceKey = input.workspaceRoot ? normalizeWorkspaceKey(input.workspaceRoot) : null;
          assertKeyFree(next.workspaceKey, id);
          // Another folder may be another repository: its address is read again. Losing the folder says nothing of it.
          if (next.workspaceKey && next.workspaceKey !== current.workspaceKey) next.repository = null;
        }
        if (input.repository !== undefined) {
          next.repository = input.repository === null ? null : service.repositoryFor(id, input.repository);
          // Keyed by its repository from now on: the folder that was its key on a machine goes.
          if (next.repository) next.onMachine = null;
        }
        if (input.onMachine !== undefined) {
          if (!hooks.byRepository) {
            throw new AppError(
              "VALIDATION",
              "A project here is keyed by its folder on this computer: set workspaceRoot",
            );
          }
          if (next.repository) {
            throw new AppError("VALIDATION", `${current.title} is keyed by its repository, ${next.repository}`);
          }
          if (id === storedGeneralId()) {
            throw new AppError("VALIDATION", "The General project belongs to no folder");
          }
          assertMachineFolder(input.onMachine);
          assertOnMachineFree(input.onMachine, id);
          // A remote seen in the folder it had is the old folder's, unless the folder stays.
          const same =
            current.onMachine?.machineId === input.onMachine.machineId &&
            normalizeWorkspaceKey(current.onMachine.folder) === normalizeWorkspaceKey(input.onMachine.folder);
          next.onMachine = { ...input.onMachine, remote: same ? (current.onMachine?.remote ?? null) : null };
          // Its machine is where it runs, as for a new one.
          next.runOn = input.onMachine.machineId;
        }
        if (input.icon !== undefined) next.icon = input.icon;
        if (input.reviewSkill !== undefined) next.reviewSkill = input.reviewSkill;
        if (input.reviewModel !== undefined) next.reviewModel = overrideValue(input.reviewModel);
        if (input.planSkill !== undefined) next.planSkill = input.planSkill;
        if (next.onMachine && input.runOn !== undefined && input.runOn !== next.onMachine.machineId) {
          throw folderOnMachine(repos, next, next.onMachine);
        }
        // Re-saving the machine already chosen isn't refused: only a change is checked.
        if (input.runOn !== undefined && input.runOn !== (next.runOn ?? null)) {
          next.runOn = machineChoice(repos, input.runOn, {
            project: next,
            checkout: hooks.checkout ?? unknownCheckout,
          });
        }
        next.runOn = runOnOf(next);
        if (input.targetBranch !== undefined) next.targetBranch = input.targetBranch;
        if (!next.repository && next.targetBranch) {
          if (input.targetBranch) {
            throw new AppError(
              "VALIDATION",
              `${next.title} would have no repository, so ${input.targetBranch} can't be its target branch`,
            );
          }
          // A branch of a repository it no longer has, however it lost it.
          next.targetBranch = null;
        }
        if (input.collapsed !== undefined) next.collapsed = input.collapsed;
        if (input.archived !== undefined)
          next.archivedAt = input.archived ? (current.archivedAt ?? next.updatedAt) : null;
        repos.projects.update(next);
        if ((next.targetBranch ?? null) !== (current.targetBranch ?? null)) {
          // Asked with its repository as it is now, which the same change may have set.
          if (next.targetBranch) assertTargetBranch(repos, next.targetBranch, id, null);
          // Its tasks' summaries say where their work goes.
          for (const task of repos.tasks.list({ projectId: id })) fx.task(task.id);
        }
        if (next.repository !== current.repository) {
          if (current.repository) disownEpicBranches(id, fx);
          syncEpicsByRepository(id, fx);
        }
        keepKeyFolder(current, next);
        fx.project(id);
        // Where its work without a task runs follows its folder's machine or its repository (workPlaces.placeOf): the
        // Automations page and machines' configs are refreshed now, not at the next Sail change.
        const onMachineOf = (p: Project) => (p.onMachine ? `${p.onMachine.machineId}\n${p.onMachine.folder}` : null);
        if (onMachineOf(next) !== onMachineOf(current) || next.repository !== current.repository) fx.sail();
        if (repos.inCloud && next.runOn !== (current.runOn ?? null)) {
          machineChanged(fx, id, current.runOn ?? null, isOwner());
        }
        // Clients drop an archived lane's tasks; unarchiving must send them back.
        if (current.archivedAt && !next.archivedAt) {
          for (const task of repos.tasks.list({ projectId: id })) fx.task(task.id);
          hooks.onUnarchived?.(id);
        }
        return next;
      });
    },

    fillRepository(id, workspaceRoot, address) {
      core.write((fx) => {
        // Deleted, moved to another folder or given an address while git was read.
        const current = repos.projects.get(id);
        if (!current || current.repository || current.workspaceRoot !== workspaceRoot) return;
        repos.projects.update({ ...current, repository: address, updatedAt: nowIso() });
        syncEpicsByRepository(id, fx);
        fx.project(id);
      });
    },

    noticeRemote,

    keyByRemote(id, noticed) {
      return core.write(() => {
        const current = repos.projects.get(id);
        const key = current?.onMachine;
        if (!key?.remote || current?.archivedAt || lockOn(id)) return null;
        if (key.machineId !== noticed.machineId || key.folder !== noticed.folder || key.remote !== noticed.remote) {
          return null;
        }
        if (repos.projects.byRepository(key.remote).some((p) => p.id !== id)) return null;
        return service.update(id, { repository: key.remote });
      });
    },

    ofFolder: (machineId, folder) => ownFolderOn(machineId, folder) ?? null,

    setT3Project(id, t3ProjectId) {
      return core.write((fx) => {
        const current = get(id);
        if (current.t3ProjectId === t3ProjectId) return current;
        const next: Project = { ...current, t3ProjectId, updatedAt: nowIso() };
        repos.projects.update(next);
        fx.project(id);
        return next;
      });
    },

    repositoryFor(id, repository) {
      const address = addressOf(repository);
      assertRepositoryFree(address, id);
      return address;
    },
    setChecklist(id, input) {
      return core.write((fx) => {
        const current = get(id);
        const next: Project = {
          ...current,
          checklist: editChecklist(current.checklist ?? null, input, () => randomUUID().slice(0, 8)),
          updatedAt: nowIso(),
        };
        repos.projects.update(next);
        fx.project(id);
        return next;
      });
    },

    proposeChecks(id, proposed, source) {
      return core.write((fx) => {
        const current = get(id);
        const now = nowIso();
        const { checklist, capped } = proposeChecks(current.checklist ?? null, proposed, now, source, () =>
          randomUUID().slice(0, 8),
        );
        const next: Project = { ...current, checklist, updatedAt: now };
        repos.projects.update(next);
        fx.project(id);
        return { project: next, capped };
      });
    },

    recordLastVerify(id, lastVerify) {
      core.write((fx) => {
        const current = get(id);
        const next: Project = {
          ...current,
          checklist: withLastVerify(current.checklist ?? null, lastVerify),
          updatedAt: nowIso(),
        };
        repos.projects.update(next);
        fx.project(id);
      });
    },

    reorder(ids) {
      core.write((fx) => {
        const all = repos.projects.list(true);
        const byId = new Map(all.map((p) => [p.id, p]));
        for (const id of ids) if (!byId.has(id)) throw notFound("Project", id);
        const listed = new Set(ids);
        const order = [...ids, ...all.filter((p) => !listed.has(p.id)).map((p) => p.id)];
        const keys = generateNKeysBetween(null, null, order.length);
        const now = nowIso();
        order.forEach((id, i) => {
          const project = byId.get(id)!;
          if (project.position === keys[i]) return;
          repos.projects.update({ ...project, position: keys[i]!, updatedAt: now });
          fx.project(id);
        });
      });
    },

    allTaskIds: (id) => repos.tasks.idsForProject(get(id).id),

    runOnWith(id, { runOn, repository }) {
      const project = get(id);
      return runOnOf({
        ...project,
        ...(runOn === undefined ? {} : { runOn }),
        ...(repository === undefined ? {} : { repository, onMachine: null }),
      });
    },

    delete(id) {
      const deleted = core.write((fx) => {
        get(id);
        const taskIds = repos.tasks.idsForProject(id);
        for (const taskId of taskIds) fx.taskDeleted(taskId);
        // Tasks elsewhere that blocked, or were blocked by, these lose the relation (ON DELETE CASCADE).
        for (const other of repos.relations.neighbours(taskIds)) if (!taskIds.includes(other)) fx.task(other);
        // Tasks elsewhere that were closed against these lose the link (ON DELETE SET NULL); refresh their cards.
        for (const resolved of repos.tasks.resolvedBy(taskIds)) {
          if (resolved.projectId !== id) fx.task(resolved.id);
        }
        // ...and resolvers elsewhere drop these from their "Also resolved" list.
        for (const task of repos.tasks.getMany(taskIds)) {
          if (task.resolvedByTaskId && !taskIds.includes(task.resolvedByTaskId)) fx.detail(task.resolvedByTaskId);
        }
        repos.projects.delete(id);
        fx.projectDeleted(id);
        return taskIds;
      });
      // After the commit: a delete that rolled back keeps its images.
      hooks.onTasksDeleted?.(deleted);
    },
  };
  return service;
}
