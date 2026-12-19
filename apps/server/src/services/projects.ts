import {
  editChecklist,
  normalizeWorkspaceKey,
  overrideValue,
  proposeChecks,
  withLastVerify,
  repositoryAddressOf,
  repositoryName,
  RUN_HERE,
  ANY_MACHINE,
  workspaceBasename,
  type MachineProjectState,
  type Project,
  type ProjectOnMachine,
} from "@repo/contracts";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { nowIso } from "../db/database.ts";
import { AppError, needsRunner, notFound } from "../errors.ts";
import { canonicalPath } from "../sail/worktrees.ts";
import { approveDefaultMachine } from "./approvals.ts";
import type { Core } from "./core.ts";
import { isOwner } from "./requester.ts";
import type { ProjectRef, ProjectsService } from "./types.ts";

/** True when `key` is `root` or lies inside it (segment-boundary aware). */
export function isWithinWorkspace(key: string, root: string): boolean {
  if (key === root) return true;
  return key.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * The folder above `dir` to look in next for a repository, or null at the root of the disk or at one of
 * GIT_CEILING_DIRECTORIES, which git itself never looks in from below. The test suite sets it to its temp folder, so a
 * `.git` above that can't make a test's plain folder a checkout.
 */
function parentToSearch(dir: string): string | null {
  const parent = dirname(dir);
  if (parent === dir) return null;
  const real = canonicalPath(parent);
  // Windows paths ignore case (`c:\users` is `C:\Users`), and git there compares them so.
  const same =
    process.platform === "win32"
      ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
      : (a: string, b: string) => a === b;
  return gitCeilings().some((ceiling) => same(ceiling, real)) ? null : parent;
}

/**
 * GIT_CEILING_DIRECTORIES as git reads it (`setup.c`): a relative entry is skipped; an absolute one is its real path,
 * so a ceiling named through a link stops the walk where it leads, and is skipped when that can't be read (a link
 * gone, `gone/..`). Entries after an empty one are taken as written, unresolved, `..` and all, less a trailing slash.
 */
function gitCeilings(): string[] {
  const trailingSlash = process.platform === "win32" ? /[\\/]$/ : /\/$/;
  let asWritten = false;
  const ceilings: string[] = [];
  for (const entry of (process.env.GIT_CEILING_DIRECTORIES ?? "").split(delimiter)) {
    if (!entry) asWritten = true;
    else if (!isAbsolute(entry)) continue;
    else if (asWritten) ceilings.push(entry.length > 1 && trailingSlash.test(entry) ? entry.slice(0, -1) : entry);
    else {
      try {
        ceilings.push(realpathSync.native(entry));
      } catch {
        // Unreadable: git skips it.
      }
    }
  }
  return ceilings;
}

/**
 * The enclosing git repository root of `path` (nearest ancestor containing `.git`), or `path`
 * itself when it isn't inside a repository or doesn't exist on this machine. Agents often work
 * in a subfolder; auto-created projects should be the whole repo.
 */
export function repositoryRootOf(path: string): string {
  let dir = resolve(path);
  if (!existsSync(dir)) return path;
  for (;;) {
    if (existsSync(resolve(dir, ".git"))) return dir;
    const parent = parentToSearch(dir);
    if (parent === null) return path;
    dir = parent;
  }
}

/**
 * Whether `path` is an existing folder outside any git repository: none in it or any folder above it. A project rooted
 * in a subfolder of a checkout (`<repo>/apps/web`) is in one, so Sail and sessions make worktrees of that repository.
 * Judged where the path leads, not by its spelling: a link into a checkout, or `alias/..` that leads to one, is in it.
 */
export function isPlainFolder(path: string): boolean {
  if (!existsSync(path)) return false;
  return !existsSync(resolve(repositoryRootOf(canonicalPath(path)), ".git"));
}

/** Where a path inside a linked git worktree sits: the worktree's root, the main checkout's, and the same path there. */
export interface WorktreeLocation {
  worktree: string;
  main: string;
  path: string;
}

/**
 * When `path` lies inside a linked git worktree (`git worktree add`, T3 Code, Claude Code), where it is and the
 * same relative path in the repository's main checkout; otherwise null. Reads git's files rather than running
 * git, so it stays synchronous and needs no git on PATH. Submodules (no `commondir`), worktrees of bare
 * repositories and anything unreadable are not mapped.
 */
export function mainCheckoutOf(path: string): WorktreeLocation | null {
  try {
    const start = resolve(path);
    if (!existsSync(start)) return null;
    let root = start;
    for (;;) {
      const dotGit = resolve(root, ".git");
      if (existsSync(dotGit)) {
        // A directory is a main checkout (or a plain repo): nothing to map.
        if (!statSync(dotGit).isFile()) return null;
        const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
        if (!gitdir) return null;
        const adminDir = resolve(root, gitdir);
        const commondirFile = resolve(adminDir, "commondir");
        if (!existsSync(commondirFile)) return null;
        const commonDir = resolve(adminDir, readFileSync(commondirFile, "utf8").trim());
        if (basename(commonDir) !== ".git") return null;
        const main = dirname(commonDir);
        if (main === root || !existsSync(main)) return null;
        return { worktree: root, main, path: join(main, relative(root, start)) };
      }
      const parent = parentToSearch(root);
      if (parent === null) return null;
      root = parent;
    }
  } catch {
    return null;
  }
}

/** The settings key holding the id of the General project (see `ProjectsService.general`). */
export const GENERAL_PROJECT_KEY = "generalProjectId";

/** A plain word, not the product name, so it reads right whatever the app is called. */
const GENERAL_TITLE = "General";

/** Projects: lanes on the board, optionally bound to a workspace folder. */
/**
 * A machine choice as it is stored (contracts runOn.ts): a connected machine's id, `any` (a cloud board's Any machine),
 * or null for this machine. Throws VALIDATION for a machine the board doesn't have.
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
    onUnarchived?: (projectId: string) => void;
    onTasksDeleted?: (taskIds: readonly string[]) => void;
    checkout?: MachineCheckoutLookup;
    /** In the cloud: the repository is a project's key, and no folder is named or read. */
    byRepository?: boolean;
  } = {},
): ProjectsService {
  const { repos } = core;

  const get = (id: string): Project => {
    const project = repos.projects.get(id);
    if (!project) throw notFound("Project", id);
    return project;
  };

  // Projects being moved to another board (ADR 0040), with why: nothing else changes them or their tasks meanwhile.
  // Their tasks as they were when locked too, the trash's included: a task taken out of the project, deleted or purged
  // has a project other than the locked one by the time the write ends, or none.
  const locked = new Map<string, { why: string; tasks: ReadonlySet<string> }>();
  core.beforeCommit((marks) => {
    if (locked.size === 0) return;
    const projects = new Set(marks.projects);
    for (const id of marks.tasks) {
      const task = repos.tasks.getAny(id);
      if (task) projects.add(task.projectId);
    }
    for (const id of projects) {
      const lock = locked.get(id);
      if (lock) throw new AppError("CONFLICT", lock.why);
    }
    for (const lock of locked.values()) {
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
   * Whether two spellings name one folder on `machine`: on Windows whatever their case and slashes, as its file system
   * reads them; elsewhere only as written, but for doubled and trailing slashes, since a backslash or a space is part of
   * a name. A leading `//` is kept: POSIX leaves what it names to the system.
   */
  const sameFolderOn = (machine: { platform: string | null }, a: string, b: string): boolean => {
    if (machine.platform?.startsWith("win32")) return normalizeWorkspaceKey(a) === normalizeWorkspaceKey(b);
    const tidy = (path: string) => {
      const head = /^\/\/(?!\/)/.test(path) ? "/" : "";
      const body = path.slice(head.length).replace(/\/{2,}/g, "/");
      return head + (body.length > 1 ? body.replace(/\/$/, "") : body);
    };
    return tidy(a) === tidy(b);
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

  const matchWorkspace = (path: string): Project | undefined => {
    const key = normalizeWorkspaceKey(path);
    return repos.projects
      .withWorkspace()
      .filter((p) => isWithinWorkspace(key, p.workspaceKey!))
      .sort((a, b) => b.workspaceKey!.length - a.workspaceKey!.length)[0];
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
    const path = ref.workspacePath?.trim();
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
        const match = matchOnMachine(ref.machineId, path);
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
    // In the cloud, a folder that has a git remote by now is still the project it was keyed as, until the owner gives
    // that project its repository: never a second project for the same folder.
    const match =
      (path && !hooks.byRepository ? matchPath(path) : null) ??
      (repository ? matchRepository(addressOf(repository)) : null) ??
      (hooks.byRepository && path && ref.machineId ? matchOnMachine(ref.machineId, path, true) : null);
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
   * In the cloud: a call `machineId` passed on names a repository for a folder that is a project's key there, so that
   * folder has gained a git remote. It is kept on the project, for the owner to key it by
   * (cortex.md#projects-by-machine-and-folder). A project being moved is left alone: nothing changes it meanwhile.
   */
  function noticeRemote(machineId: string, path: string, repository: string) {
    const address = repositoryAddressOf(repository);
    const project = address ? matchOnMachine(machineId, path, true) : undefined;
    if (!address || !project?.onMachine || project.onMachine.remote === address || locked.has(project.id)) return;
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

  function matchPath(path: string): Project | undefined {
    const literal = matchWorkspace(path);
    const location = mainCheckoutOf(path);
    const boundToWorktree =
      literal && location && isWithinWorkspace(literal.workspaceKey!, normalizeWorkspaceKey(location.worktree));
    return location && !boundToWorktree ? (matchWorkspace(location.path) ?? literal) : literal;
  }

  const service: ProjectsService = {
    list: (opts) => repos.projects.list(opts?.includeArchived ?? false),
    get,
    lockForMove(id, why) {
      if (why === null) locked.delete(id);
      else locked.set(id, { why, tasks: new Set(repos.tasks.idsForProject(id)) });
    },
    lockedForMove: (id) => locked.get(id)?.why ?? null,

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
      const path = workspacePath?.trim();
      if (path && !hooks.byRepository && matchPath(path)) return true;
      if (path && hooks.byRepository && ref.machineId && matchOnMachine(ref.machineId, path)) return true;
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
      const path = ref.workspacePath?.trim();
      if (hooks.byRepository && path && ref.machineId && !ref.repository?.trim()) {
        return { project: service.create({ onMachine: { machineId: ref.machineId, folder: path } }), created: true };
      }
      if (!path || hooks.byRepository) return { project: service.create(repository), created: true };
      // Never a lane named after a worktree: the project is the main repo's, however the agent got here.
      // The main checkout's root, not the mapped path: a folder that exists only on the worktree's branch isn't there.
      const project = service.create({
        workspaceRoot: mainCheckoutOf(path)?.main ?? repositoryRootOf(path),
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
          const archived = matchOnMachine(onMachine.machineId, onMachine.folder, true);
          if (archived?.archivedAt) {
            // Found by the looser key (`a\b` as `a/b`), so brought back only when its machine names the same folder.
            const machine = repos.fleet.get(onMachine.machineId);
            if (machine && !sameFolderOn(machine, archived.onMachine!.folder, onMachine.folder)) {
              throw new AppError(
                "CONFLICT",
                `${onMachine.folder} can't be told apart from ${archived.onMachine!.folder} on ${machine.name}: choose another folder`,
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
        if (archived?.archivedAt) return service.update(archived.id, { archived: false });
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
          variables: [],
          // Its folder's machine is where it runs, fixed.
          runOn: onMachine?.machineId ?? null,
          checklist: null,
          position: nextPosition(),
          collapsed: false,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        repos.projects.insert(project);
        keepKeyFolder(null, project);
        fx.project(project.id);
        return project;
      });
    },

    machineChoice(projectId, runOn) {
      return machineChoice(repos, runOn, { project: get(projectId), checkout: hooks.checkout ?? unknownCheckout });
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
          next.repository = input.repository === null ? null : addressOf(input.repository);
          assertRepositoryFree(next.repository, id);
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
        // Which projects a custom automation still needs a variable in shows on its row.
        if (input.variables !== undefined) {
          next.variables = input.variables;
          fx.sail();
        }
        if (input.collapsed !== undefined) next.collapsed = input.collapsed;
        if (input.archived !== undefined)
          next.archivedAt = input.archived ? (current.archivedAt ?? next.updatedAt) : null;
        repos.projects.update(next);
        keepKeyFolder(current, next);
        fx.project(id);
        // Where its work without a task runs follows its folder's machine or its repository (workPlaces.placeOf): the
        // Sail page and machines' configs are refreshed now, not at the next Sail change.
        const onMachineOf = (p: Project) => (p.onMachine ? `${p.onMachine.machineId}\n${p.onMachine.folder}` : null);
        if (onMachineOf(next) !== onMachineOf(current) || next.repository !== current.repository) fx.sail();
        // Its tasks not started yet follow the default: their cards say when they have no machine to start on, and the
        // machine is part of what the owner approved (approvals.ts).
        if (repos.inCloud && next.runOn !== current.runOn) {
          for (const status of ["backlog", "planned"] as const) {
            for (const task of repos.tasks.list({ projectId: id, status, includeArchived: true })) fx.task(task.id);
          }
          if (isOwner()) approveDefaultMachine(repos, id, current.runOn ?? null);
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
        fx.project(id);
      });
    },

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
