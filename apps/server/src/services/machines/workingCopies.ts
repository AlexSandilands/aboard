import {
  SAIL_ACTIVE_STATUSES,
  CHANGE_LOG_FORMAT,
  type RepoPrReviewed,
  type SailRun,
  type NotifyInput,
  type ChangesResponse,
  type CarriedTask,
  type CopiedProject,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { AppError } from "../../errors.ts";
import { folderLooks, LOOK_MS, type FolderLooks, type FolderSeen } from "../../fleet/runner/folderLooks.ts";
import type { FolderGate } from "../../fleet/runner/folderReads.ts";
import {
  FolderSilentError,
  isFullPath,
  openProjectFolder,
  projectFolderRefusal,
} from "../../fleet/runner/projectFolders.ts";
import type { Core } from "../core.ts";
import type { ResolveMatch } from "../notifications.ts";
import type { ProjectsService, Services } from "../types.ts";

// A runner's side of its board (docs/features/fleet.md): which of its projects are which of the board's, and the
// ordered log of the notifications it raised, which the board reads (with what its own Sail did from before it ran
// none, until those entries drain). It keeps no copy of the board's tasks: a call about one carries the task
// (`carried`, ADR 0042).

/** Entries in one answer to the board; it asks again for the rest. */
const ENTRIES_PER_READ = 200;
/** Where a runner keeps the revision of the board's settings it last took. */
const SETTINGS_REVISION_KEY = "settings_revision";
/** Where a runner keeps whether its owner lets its sessions be read from elsewhere (Share session history). */
const SESSIONS_SHARED_KEY = "sessions_shared";
/** Where a runner keeps whether Cortex said its agents may pass on the owner's yes (ADR 0056). */
const PASSES_ON_YES_KEY = "passes_on_yes";

export interface WorkingCopiesService {
  /** On a runner: the revision of the board's settings it last took (`PUT /fleet/settings`); null when it never did. */
  settingsRevision(): string | null;
  setSettingsRevision(revision: string | null): void;
  /**
   * On a runner: whether the board said this machine shares its session history, as it last sent it with its settings.
   * Kept, so a runner that restarts doesn't serve transcripts before the board has sent it again. On until told.
   */
  sessionsShared(): boolean;
  setSessionsShared(on: boolean): void;
  /**
   * On a runner: whether its agents are offered approve_task, as Cortex last sent it with its settings. Off until told. It
   * only lists the tool: Cortex decides at each call.
   */
  passesOnYes(): boolean;
  setPassesOnYes(on: boolean): void;
  /** The runner's project for one of the board's, or null when it has none yet (see `adoptProject`). */
  projectFor(project: CopiedProject): Project | null;
  /** The board's id for one of this runner's projects; null for one the board hasn't named. */
  boardProjectId(projectId: string): string | null;
  /** Every project the board has given this runner, with the board's id for it and the URL it was cloned from. */
  boardProjects(): Array<{ boardId: string; project: Project; remoteUrl: string | null; checkout: string | null }>;
  /** Makes the runner's project for one of the board's, at the folder it was cloned to (none for a project with no repository). */
  adoptProject(project: CopiedProject, workspaceRoot: string | null): Project;
  /**
   * The runner's project for one of the board's with no repository: at the folder the board sent for this machine (a
   * project keyed by its folder here, cortex.md#projects-by-machine-and-folder), else with no folder. Moved there when
   * the board points it at another folder. Throws CONFLICT for a folder that isn't there, and `FolderSilentError` for one
   * that doesn't open in time.
   */
  folderProject(project: CopiedProject): Promise<Project>;
  /**
   * A task Cortex sent with work for it (ADR 0042), in this machine's project for it: a runner of Cortex keeps no copy.
   * Throws CONFLICT while that project has no folder here, and as `folderProject` does.
   */
  carried(carried: CarriedTask): Promise<TaskSummary>;
  /**
   * The folder the user chose for one of the board's projects here (ADR 0019), recorded for its project; null when the
   * runner has no such project or none was chosen. A clone the runner made by itself before is never one.
   */
  checkoutOf(project: CopiedProject): string | null;
  /** Every project the board has given this runner with a repository, and the folder chosen for it (null for none). */
  checkouts(): Array<{ boardId: string; title: string; checkout: string | null }>;
  /**
   * Makes `folder` the checkout of one of the board's projects: adopts the project there when this runner has none,
   * otherwise moves the project it has. The folder is checked by the caller. Throws CONFLICT while the runner runs
   * anything for the project, when another of its projects is at that folder, and when the folder stopped answering.
   */
  setCheckout(project: CopiedProject, folder: string, machineName?: string): Promise<Project>;
  /**
   * Forgets one of the board's projects, by the board's id for it, once the board no longer has it (moved to another
   * board, or deleted): the mapping goes, and so does the runner's project, or only its folder while tasks are in it,
   * so the folder no longer reads as this store's. Throws CONFLICT while the runner runs anything for it. False when the
   * runner had no such project.
   */
  forgetProject(boardProjectId: string, machineName?: string): boolean;
  /**
   * What the board hasn't applied: the entries after `after`. `epoch` is the log the board's position belongs to;
   * when it isn't this runner's (its database was replaced), the answer starts from the beginning. Entries the board
   * has applied are dropped.
   */
  changes(after: number, epoch: string | undefined): Pick<ChangesResponse, "epoch" | "head" | "entries">;
  /** Calls `listener` after each write that added to the log. */
  onAppended(listener: () => void): void;
  /**
   * Logs a run of this machine's own Sail as it now stands, inside the write that changed it, under the board's
   * id for its project. Nothing on Cortex. A runner runs no engine of its own and the runs Cortex sends it (`machine:`
   * keys) aren't logged, so this logs none now; the log's older entries are still read until they drain.
   */
  logRun(run: SailRun): void;
  /**
   * Logs what this runner's Sail did on another person's PR, with the board's id for its project. Nothing on Cortex.
   * Only Sail's Review PRs reports one (repoPrReviews' `reviewed`, `rewait`, `clearReady`), and a runner starts no
   * engine, so this logs none now; the log's older entries are still read until they drain.
   */
  logRepoPr(reviewed: RepoPrReviewed): void;
  /** Logs a notification raised here, for the board's inbox. Nothing on Cortex. */
  logNotice(input: NotifyInput): void;
  /**
   * Logs a resolve made here, so the board marks the same notifications read. Only one that marked something read
   * here, or the first since a notification it covers was raised: a poller resolves on every read.
   */
  logResolve(match: ResolveMatch, changed: number): void;
  /** The board's id for one of this runner's projects, else null (a project made here the board hasn't named). */
  boardProjectOf(projectId: string | null): string | null;
}

export function createWorkingCopiesService(
  core: Core,
  deps: {
    projects: ProjectsService;
    /** The service layer, for the machine's name; read lazily, since this is part of it. */
    services: () => Services;
    /** A runner logs; Cortex has nothing to log. */
    logs: boolean;
    /** The home folder, and the runner's own folders (its data dir, its worktrees): never a project's folder. */
    folders?: { home: string; own: readonly string[] };
    /** How a folder is opened and looked up; the runner's own ways unless a test sets them. */
    gate?: FolderGate;
    looks?: FolderLooks;
  },
): WorkingCopiesService {
  const { repos } = core;
  const copies = repos.workingCopies;
  const looks = deps.looks ?? folderLooks;
  const home = deps.folders?.home ?? homedir();
  const listeners: Array<() => void> = [];
  let appended = false;
  /** Resolves already logged since a notification they cover was last raised, by their match. */
  const resolvesLogged = new Set<string>();
  const matchKey = (match: ResolveMatch): string =>
    "keyPrefix" in match ? `key:${match.keyPrefix}` : `task:${match.taskId}:${match.kind}`;

  const epoch = (): string => {
    const stored = copies.state("epoch");
    if (stored) return stored;
    const fresh = randomUUID();
    core.write(() => copies.setState("epoch", fresh));
    return fresh;
  };

  const append = (kind: string, taskId: string, payload: unknown): void => {
    copies.append({ version: CHANGE_LOG_FORMAT, kind, taskId, at: core.now().toISOString(), payload });
    appended = true;
  };

  if (deps.logs) {
    core.afterCommit(() => {
      if (!appended) return;
      appended = false;
      for (const listener of listeners) listener();
    });
  }

  const adopt = (project: CopiedProject, workspaceRoot: string | null): Project =>
    core.write(() => {
      const made = workspaceRoot
        ? deps.projects.resolveOrCreate({ workspacePath: workspaceRoot }).project
        : deps.projects.create({ title: project.title });
      const named = made.title === project.title ? made : deps.projects.update(made.id, { title: project.title });
      copies.setProject({
        projectId: named.id,
        boardId: project.id,
        remote: project.remote,
        remoteUrl: project.remoteUrl,
      });
      return named;
    });

  /**
   * The mapping of one of the board's projects: its own, or one the runner made for the same repository that no board
   * project has named yet (an agent's). Never another board project's of the same repository, which the lookup by
   * repository would otherwise hand back.
   */
  const ownMapping = (project: CopiedProject) => {
    const mapping = copies.projectFor(project.id, project.remote);
    return mapping && (mapping.boardId === project.id || mapping.boardId === null) ? mapping : null;
  };

  /**
   * Opens `folder`, or refuses it, and looks it up, and the root of every project, the archived ones too: what `projectsAt` and
   * `assertMadeFor` then compare without reading a disk, in the write itself. Each root is looked at again, so a link
   * retargeted since it was chosen counts where it leads now; one that doesn't answer is where it was last seen, else as
   * written. Nothing may be awaited between this and the write: it ends only once every root there is by then was looked
   * at, so of two calls at once the second finds the first's project.
   */
  const lookAround = async (folder: string): Promise<FolderSeen> => {
    const found: { seen?: FolderSeen } = {};
    const read = async () => void (found.seen = await looks.lookOpened(folder));
    await openProjectFolder(folder, { gate: deps.gate, home, read });
    const { seen } = found;
    if (!seen) throw new FolderSilentError(folder, folder, home);
    const deadline = Date.now() + LOOK_MS;
    const asked = new Set<string>();
    for (;;) {
      const roots = deps.projects.list({ includeArchived: true }).flatMap((p) => p.workspaceRoot ?? []);
      const fresh = roots.filter((root) => root !== folder && !asked.has(root));
      if (fresh.length === 0) return seen;
      for (const root of fresh) asked.add(root);
      await looks.look(fresh, Math.max(0, deadline - Date.now()));
    }
  };

  const isAt = (p: Project, at: FolderSeen): boolean =>
    p.workspaceRoot !== null && looks.place(p.workspaceRoot).key === at.key;

  /**
   * The runner's projects rooted at the folder (not one whose folder merely holds it), by its key (`folderKey`): a link to
   * it, `..` after one, a trailing slash or another case names the same folder.
   */
  const projectsAt = (at: FolderSeen): Project[] => deps.projects.list().filter((p) => isAt(p, at));

  /** Whether `p` is another board project's than `boardProjectId`'s. */
  const ownedElsewhere = (p: Project, boardProjectId: string) => {
    const owner = copies.project(p.id)?.boardId;
    return Boolean(owner) && owner !== boardProjectId;
  };

  /**
   * Refuses the project the projects table made or brought back for `folder` unless it is that folder and nobody else's.
   * The table finds a folder by a looser key (`a\b` and `a/b` alike) and brings an archived one back whoever's it was;
   * thrown inside the write, so bringing it back is undone.
   */
  const assertMadeFor = (
    made: Project,
    folder: string,
    at: FolderSeen,
    boardProjectId: string,
    machine: string,
  ): void => {
    if (isAt(made, at)) {
      if (!ownedElsewhere(made, boardProjectId)) return;
      // The same folder, another project's: naming it twice would read as two folders.
      throw new AppError("CONFLICT", `${folder} is already another project's folder on ${machine}`);
    }
    throw new AppError(
      "CONFLICT",
      `${folder} can't be told apart from ${made.workspaceRoot ?? "another folder"} on ${machine}: choose another folder`,
    );
  };

  const service: WorkingCopiesService = {
    projectFor(project) {
      const mapping = copies.projectFor(project.id, project.remote);
      if (!mapping) return null;
      try {
        return deps.projects.get(mapping.projectId);
      } catch {
        return null;
      }
    },

    boardProjectId: (projectId) => copies.project(projectId)?.boardId ?? null,

    boardProjects() {
      return copies.allProjects().flatMap((mapping) => {
        if (!mapping.boardId) return [];
        try {
          const project = deps.projects.get(mapping.projectId);
          return [{ boardId: mapping.boardId, project, remoteUrl: mapping.remoteUrl, checkout: mapping.checkout }];
        } catch {
          return [];
        }
      });
    },

    adoptProject: adopt,

    async carried(carried) {
      const project =
        carried.project.remote === null
          ? await service.folderProject(carried.project)
          : service.projectFor(carried.project);
      if (!project?.workspaceRoot) {
        const machine = deps.services().settings.get().machineName;
        throw new AppError(
          "CONFLICT",
          `${carried.project.title} isn't set up on ${machine}: choose its folder under Settings › Projects`,
        );
      }
      return { ...carried.task, projectId: project.id };
    },

    async folderProject(project) {
      const knownHere = () => {
        const mapping = copies.projectFor(project.id, project.remote);
        return mapping ? deps.projects.get(mapping.projectId) : null;
      };
      const folder = project.folder ?? null;
      if (!folder) return knownHere() ?? adopt(project, null);
      const machineName = () => deps.services().settings.get().machineName;
      const cant = (why: string) => new AppError("CONFLICT", `${project.title} can't use that folder: ${why}`);
      if (!isFullPath(folder)) throw cant(`${folder} isn't a full path; choose the folder again`);
      const seen = await lookAround(folder);
      // Everything from here on is decided at once, from what was just seen.
      const known = knownHere();
      if (seen.state === "missing") {
        throw new AppError(
          "CONFLICT",
          `${project.title}'s folder on ${machineName()}, ${folder}, isn't there any more`,
        );
      }
      // As the folders a user chooses are judged (projectFolders.ts): Cortex's word alone doesn't make a file, a
      // relative path or the runner's own data a project's folder.
      const refusal = projectFolderRefusal(folder, seen, { home, forbidden: deps.folders?.own ?? [], machineName });
      if (refusal) throw cant(refusal);
      // Kept as Cortex spells it, judged by its key. Another board project's folder is refused even to a project that
      // already has it by name: a link retargeted since would otherwise carry it into the other's folder.
      const at = projectsAt(seen);
      if (at.some((p) => p.id !== known?.id && ownedElsewhere(p, project.id))) {
        throw new AppError("CONFLICT", `${folder} is already another project's folder on ${machineName()}`);
      }
      if (known && at.some((p) => p.id === known.id)) return known;
      return core.write(() => {
        // The runner's project at exactly that folder, never one whose folder merely holds it: resolving `/notes/drafts`
        // would find `/notes`, another of the board's projects, and the two would take turns with its folder.
        const existing = projectsAt(seen).find((p) => p.id !== known?.id) ?? null;
        if (existing && ownedElsewhere(existing, project.id)) {
          throw new AppError("CONFLICT", `${folder} is already another project's folder on ${machineName()}`);
        }
        const mapped = { boardId: project.id, remote: project.remote, remoteUrl: project.remoteUrl };
        if (known && !existing) {
          // Pointed at another folder on the board: the project here moves with it, and its T3 Code project is matched
          // again. A mapping names one project of the runner's, so no other board project's moves with it.
          deps.projects.update(known.id, { workspaceRoot: folder });
          return deps.projects.setT3Project(known.id, null);
        }
        // A project of the runner's already there (an agent's) becomes the board's, as a chosen checkout does; the old
        // one is left unmapped rather than two projects claiming one folder.
        if (known) copies.dropProject(known.id);
        const made = existing ?? deps.projects.create({ title: project.title, workspaceRoot: folder });
        assertMadeFor(made, folder, seen, project.id, machineName());
        const named = made.title === project.title ? made : deps.projects.update(made.id, { title: project.title });
        copies.setProject({ projectId: named.id, ...mapped });
        return named;
      });
    },

    checkoutOf(project) {
      return ownMapping(project)?.checkout ?? null;
    },

    checkouts() {
      return copies.allProjects().flatMap((mapping) => {
        // A project with no repository needs no folder, and one the board hasn't named isn't the board's to set.
        if (!mapping.boardId || !mapping.remote) return [];
        try {
          const project = deps.projects.get(mapping.projectId);
          return [{ boardId: mapping.boardId, title: project.title, checkout: mapping.checkout }];
        } catch {
          return [];
        }
      });
    },

    async setCheckout(project, folder, machineName) {
      const seen = await lookAround(folder);
      return core.write(() => {
        const mapping = ownMapping(project);
        const machine = machineName || deps.services().settings.get().machineName;
        // A project of this runner's already at that folder: one an agent made there, or another of the board's.
        const at = projectsAt(seen);
        if (at.some((p) => ownedElsewhere(p, project.id))) {
          throw new AppError("CONFLICT", `That folder is already the checkout of another project on ${machine}`);
        }
        const existing = at.find((p) => p.id !== mapping?.projectId) ?? at[0] ?? null;
        if (mapping) {
          const running = repos.sailRuns
            .withStatus(SAIL_ACTIVE_STATUSES)
            .some((run) => run.projectId === mapping.projectId);
          if (running) {
            throw new AppError(
              "CONFLICT",
              `Sail is running something for ${project.title} on ${machine}; choose another folder once it ends`,
            );
          }
          // The board's id is recorded whichever way it was found: by remote, it may be a project an agent made here.
          const named = { ...mapping, boardId: project.id, remote: project.remote, remoteUrl: project.remoteUrl };
          if (existing && existing.id !== mapping.projectId) {
            // The folder already holds a project of this runner's (an agent's there): that one becomes the board's,
            // and the old one, with no task held, is left unmapped rather than two projects claiming one folder.
            copies.dropProject(mapping.projectId);
            copies.setProject({ ...named, projectId: existing.id });
            copies.setCheckout(existing.id, folder);
            return existing;
          }
          // The project it has, moved: never a second one, which would leave the board's id on the old one.
          deps.projects.update(mapping.projectId, { workspaceRoot: folder });
          // The T3 Code project it matched was for the old folder; the new one is matched afresh.
          const moved = deps.projects.setT3Project(mapping.projectId, null);
          copies.setProject(named);
          copies.setCheckout(mapping.projectId, folder);
          return moved;
        }
        // The runner's project at exactly that folder, else a new one there: never one whose folder merely holds it,
        // which resolving the path would find (a project rooted at ~/Projects for a clone in ~/Projects/app).
        const made = existing ?? deps.projects.create({ title: project.title, workspaceRoot: folder });
        assertMadeFor(made, folder, seen, project.id, machine);
        const adopted = made.title === project.title ? made : deps.projects.update(made.id, { title: project.title });
        copies.setProject({
          projectId: adopted.id,
          boardId: project.id,
          remote: project.remote,
          remoteUrl: project.remoteUrl,
        });
        copies.setCheckout(adopted.id, folder);
        return adopted;
      });
    },

    forgetProject(boardProjectId, machineName) {
      const machine = machineName || deps.services().settings.get().machineName;
      const forgotten = core.write(() => {
        const mapping = copies.projectFor(boardProjectId, null);
        if (!mapping || mapping.boardId !== boardProjectId) return null;
        const title = (() => {
          try {
            return deps.projects.get(mapping.projectId).title;
          } catch {
            return "that project";
          }
        })();
        if (repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).some((run) => run.projectId === mapping.projectId)) {
          throw new AppError(
            "CONFLICT",
            `Sail is running something for ${title} on ${machine}, so it keeps the project's folder for now`,
          );
        }
        copies.dropProject(mapping.projectId);
        return mapping.projectId;
      });
      if (forgotten === null) return false;
      try {
        // A task still in it (one an agent here made, from before it kept no copies) is kept: only its folder goes, so
        // no path finds it.
        if (repos.tasks.idsForProject(forgotten).length > 0) {
          deps.projects.update(forgotten, { workspaceRoot: null });
          deps.projects.setT3Project(forgotten, null);
        } else {
          // Not in a write of its own: the delete clears images after its commit.
          deps.projects.delete(forgotten);
        }
      } catch (error) {
        // Removed on the runner by hand meanwhile: nothing more to forget.
        if (!(error instanceof AppError && error.code === "NOT_FOUND")) throw error;
      }
      return true;
    },

    settingsRevision: () => repos.workingCopies.state(SETTINGS_REVISION_KEY),
    setSettingsRevision(revision) {
      if (revision === null) repos.workingCopies.deleteState(SETTINGS_REVISION_KEY);
      else repos.workingCopies.setState(SETTINGS_REVISION_KEY, revision);
    },
    sessionsShared: () => repos.workingCopies.state(SESSIONS_SHARED_KEY) !== "0",
    setSessionsShared(on) {
      repos.workingCopies.setState(SESSIONS_SHARED_KEY, on ? "1" : "0");
    },
    passesOnYes: () => repos.workingCopies.state(PASSES_ON_YES_KEY) === "1",
    setPassesOnYes(on) {
      repos.workingCopies.setState(PASSES_ON_YES_KEY, on ? "1" : "0");
    },
    changes(after, boardEpoch) {
      const own = epoch();
      const from = boardEpoch === own ? after : 0;
      if (from > 0) core.write(() => copies.dropThrough(from));
      return { epoch: own, head: copies.head(), entries: copies.entriesAfter(from, ENTRIES_PER_READ) };
    },

    onAppended: (listener) => void listeners.push(listener),

    logRun(run) {
      if (!deps.logs) return;
      const { machine: _machine, ...own } = run;
      const boardId = run.projectId ? (copies.project(run.projectId)?.boardId ?? null) : null;
      core.write(() =>
        append("run", run.taskId ?? "", {
          run: {
            ...own,
            projectId: boardId,
            // Keys that name a project (a scheduled slot, a check item) name the board's: the board then dedupes
            // by them should the work come back to it.
            dedupeKey: run.projectId && boardId ? swapId(run.dedupeKey, run.projectId, boardId) : run.dedupeKey,
          },
        }),
      );
    },

    logRepoPr(reviewed) {
      const projectId = copies.project(reviewed.state.projectId)?.boardId;
      if (!deps.logs || !projectId) return;
      core.write(() => append("repo_pr", "", { ...reviewed, state: { ...reviewed.state, projectId } }));
    },

    logNotice(input) {
      if (!deps.logs) return;
      const taskId = input.taskId ?? null;
      // A resolve it covers must be passed on again.
      for (const key of resolvesLogged) {
        const covered = key.startsWith("key:")
          ? input.dedupeKey.startsWith(key.slice(4))
          : key === `task:${taskId}:${input.kind}`;
        if (covered) resolvesLogged.delete(key);
      }
      // Only what the board has: a notification about a task made here and not yet on the board, or about nothing
      // held, still goes, and the board shows it without a task.
      core.write(() =>
        append("notice", taskId ?? "", {
          notice: { kind: input.kind, taskId, title: input.title, body: input.body, dedupeKey: input.dedupeKey },
        }),
      );
    },

    logResolve(match, changed) {
      if (!deps.logs) return;
      const key = matchKey(match);
      if (changed === 0 && resolvesLogged.has(key)) return;
      resolvesLogged.add(key);
      core.write(() => append("notice", "taskId" in match ? match.taskId : "", { resolve: match }));
    },

    boardProjectOf: (projectId) => (projectId ? (copies.project(projectId)?.boardId ?? null) : null),
  };
  return service;
}

/** A dedupe key with one project's id swapped for another's: keys travel between board and runner in the board's. */
export const swapId = (key: string, from: string, to: string): string => key.split(from).join(to);
