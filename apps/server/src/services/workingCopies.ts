import {
  SAIL_ACTIVE_STATUSES,
  BOARD_HISTORY,
  CHANGE_LOG_FORMAT,
  GaveUp,
  taskLabel,
  type HandoverFork,
  type WorkingBranch,
  type RepoPrReviewed,
  type SailRun,
  type NotifyInput,
  type ChangesResponse,
  type CarriedTask,
  type CopiedProject,
  type CopiedUsage,
  type TaskState,
  type HandOverRequest,
  type HeldEditRequest,
  type HeldEditResult,
  type HandBackReason,
  type KeptWorktree,
  type LogPosition,
  type Project,
  type ReferencesUpdate,
  type TaskReference,
  type TaskSummary,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { GATED_STATE } from "../db/repos/index.ts";
import type { WorkingCopyRole } from "../db/repos/workingCopies.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { AppError } from "../errors.ts";
import { positionAmong, type Core, type Effects, type WriteMarks } from "./core.ts";
import { ADOPTED_PREFIX } from "./sailKeys.ts";
import {
  blankTask,
  copiedEvent,
  identityOf,
  readTaskState,
  referenceOf,
  referencedIds,
  writeTaskState,
} from "./taskState.ts";
import type { ResolveMatch } from "./notifications.ts";
import type { RequestTaskSessionInput } from "./taskSessions.ts";
import type { ProjectsService, Services } from "./types.ts";

// A runner's side of held tasks (docs/features/fleet.md#held-tasks): the working copies it holds for its
// board, and the ordered log of every change to them. A held task lives in the runner's own tables under the
// board's ids, so every service and tool works on it as on a board; `working_copies` says which rows those are.

/** Entries in one answer to the board; it asks again for the rest. */
const ENTRIES_PER_READ = 200;
/** How long a dealt-with edit is remembered, in case the board sends it again. */
const EDIT_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;
/** Who wrote what a hand-over brings: the board. */
const BOARD_ACTOR = "board";
/** Where a runner keeps the revision of the board's settings it last took. */
const SETTINGS_REVISION_KEY = "settings_revision";
/** Where a runner keeps that a task is leaving it, and what giving it up did once that is known. */
const leavingKey = (taskId: string): string => `leaving:${taskId}`;
/** Set while the machine has to ask the board before it first starts the task (ADR 0039). */
const goAheadKey = (taskId: string): string => `go-ahead:${taskId}`;
const STILL_GOING = "going";

export interface WorkingCopiesService {
  /** On a runner: the revision of the board's settings it last took (`PUT /fleet/settings`); null when it never did. */
  settingsRevision(): string | null;
  setSettingsRevision(revision: string | null): void;
  /** What a task row is on this runner; null on a board, or for a task this database doesn't have. */
  role(taskId: string): WorkingCopyRole | null;
  /** The tasks this runner holds (not the ones it only references). */
  heldIds(): string[];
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
   * the board points it at another folder. Throws CONFLICT for a folder that isn't there.
   */
  folderProject(project: CopiedProject): Project;
  /**
   * A task Cortex sent with work for it (ADR 0042), in this machine's project for it: a runner of Cortex keeps no copy.
   * Throws CONFLICT while that project has no folder here.
   */
  carried(carried: CarriedTask): TaskSummary;
  /**
   * The folder the user chose for one of the board's projects here (ADR 0019), recorded for its project; null when the
   * runner has no such project or none was chosen. A clone the runner made by itself before is never one.
   */
  checkoutOf(project: CopiedProject): string | null;
  /** Every project the board has given this runner with a repository, and the folder chosen for it (null for none). */
  checkouts(): Array<{ boardId: string; title: string; checkout: string | null }>;
  /**
   * Makes `folder` the checkout of one of the board's projects: adopts the project there when this runner has none,
   * otherwise moves the project it has. The folder is checked by the caller. Throws CONFLICT while the runner holds a
   * task of the project or runs anything for it, and when another of its projects is at that folder.
   */
  setCheckout(project: CopiedProject, folder: string, machineName?: string): Project;
  /**
   * Forgets one of the board's projects, by the board's id for it, once the board no longer has it (moved to another
   * board, or deleted): the mapping goes, and so does the runner's project, or only its folder while tasks are in it,
   * so the folder no longer reads as this store's. Throws CONFLICT while the runner holds a task of it or runs anything
   * for it. False when the runner had no such project.
   */
  forgetProject(boardProjectId: string, machineName?: string): boolean;
  /** Takes a task from the board: its working copy, with the tasks it points at as references. Sending it again refreshes it. */
  accept(request: HandOverRequest, project: Project): LogPosition;
  /**
   * Gives a task back: its last state goes in the log and the copy is dropped. Releasing one not held does nothing.
   * `handBack` is the board's reason for taking a finished task back by itself, with the worktrees kept.
   */
  release(taskId: string, handBack?: { reason: HandBackReason; kept: KeptWorktree[] }): LogPosition;
  /**
   * Whether the board has taken the task away from this machine, which stops and pushes what it has of it
   * (fleet.md#the-old-machine-gives-up): nothing new starts on it here, and the copy stays until its release.
   */
  leaving(taskId: string): boolean;
  /** Marks a held task as leaving; `null` undoes it, when the board keeps it here after all. */
  setLeaving(taskId: string, leaving: true | null): void;
  /**
   * Whether this machine has to ask the board for the go-ahead before it first starts the task: the board picked it for
   * the task on Any machine (ADR 0039).
   */
  asksGoAhead(taskId: string): boolean;
  /** The board gave the go-ahead: the task starts here from now on without asking. */
  goAheadGiven(taskId: string): void;
  /** What giving the task up did, kept until its release so the board can ask for it again. */
  gaveUp(taskId: string): GaveUp | null;
  setGaveUp(taskId: string, report: GaveUp): void;
  /**
   * Records the branch made for a task taken over from another machine, and lets go of the pull requests that came
   * from the one it was forked from (their addresses are in the Logbook): nothing here goes on on them. Returns the log
   * entry that says so, for `read`.
   */
  forked(taskId: string, branch: WorkingBranch, fork: HandoverFork): number;
  /** Resolves once the board has applied the log up to an entry. Forgotten when this server stops. */
  read(entryId: number): Promise<void>;
  /**
   * What the board hasn't applied: the entries after `after`. `epoch` is the log the board's position belongs to;
   * when it isn't this runner's (its database was replaced), the answer starts from the beginning. Entries the board
   * has applied are dropped.
   */
  changes(after: number, epoch: string | undefined): Omit<ChangesResponse, "requests">;
  /** Applies an edit the board made to a held task. One sent twice is applied once. */
  applyEdit(request: HeldEditRequest): HeldEditResult;
  /**
   * Refuses an edit this runner can't read (a newer board's), logging the task's state so the board puts back what
   * it showed early.
   */
  refuseEdit(id: string, taskId: string, reason: string): HeldEditResult;
  /** Keeps the prefix the board gave this machine and the highest number the board has seen under it. */
  setNumbering(prefix: string, counter: number): void;
  /** A number the board gave out for the next task made here. */
  offerNumber(number: number): void;
  /**
   * The number for a task made here: one the board gave out when there is one, else the machine's prefix and its
   * own counter. Throws CONFLICT on a runner no board has connected to yet.
   */
  nextNumber(): { prefix: string; number: number };
  /** Calls `listener` after each write that added to the log. */
  onAppended(listener: () => void): void;
  /**
   * Logs a run of this machine's own Sail as it now stands, inside the write that changed it, under the board's
   * id for its project. Nothing on a board.
   */
  logRun(run: SailRun): void;
  /** Logs what this runner's Sail did on another person's PR, with the board's id for its project. Nothing on a board. */
  logRepoPr(reviewed: RepoPrReviewed): void;
  /**
   * Brings the tasks held ones point at up to date with the board, those this runner already has as references;
   * one that changed column is marked changed, so the engine looks at what it blocks. Then puts each held task in the
   * epic the board has it in, taking the epic as a reference when it is new here. An update without `epics` (an older
   * board's) says nothing about them. Answers whether a task changed epic.
   */
  refreshReferences(update: ReferencesUpdate): boolean;
  /**
   * Logs a notification raised here, for the board's inbox. Nothing on a board, nor while an edit the board sent is
   * applied: the board raised it already when it made the edit.
   */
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
    /** The service layer, for applying the board's edits; read lazily, since this is part of it. */
    services: () => Services;
    /** `host/owner/repo` and the URL of a folder's `origin`, read on the spot; null without one. */
    readRemote: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
    /** A runner logs changes; a board keeps this service only to answer `role`. */
    logs: boolean;
    /** What a task's sessions and runs on this machine have used, sent with its changes. */
    usageOf: (taskId: string) => CopiedUsage[];
  },
): WorkingCopiesService {
  const { repos } = core;
  const copies = repos.workingCopies;
  /** Who waits for the board to have applied the log that far. */
  const readers: Array<{ entryId: number; resolve: () => void }> = [];
  const listeners: Array<() => void> = [];
  /** Tasks whose next write logs an entry even when nothing changed: the answer to an edit. */
  const forced = new Set<string>();
  const numberPool: number[] = [];
  let appended = false;
  /** Above zero while an edit the board sent is applied: what it notifies, the board notified already. */
  let applying = 0;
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

  /** The board's name for one of this runner's projects: its own id for it when it gave one, and the repository. */
  const copiedProject = (projectId: string): CopiedProject => {
    const project = deps.projects.get(projectId);
    let mapping = copies.project(projectId);
    if (!mapping) {
      // A project made here (an agent's own folder): the board finds its own by the repository.
      const found = project.workspaceRoot ? deps.readRemote(project.workspaceRoot) : null;
      mapping = {
        projectId,
        boardId: null,
        remote: found?.remote ?? null,
        remoteUrl: found?.remoteUrl ?? null,
        checkout: null,
      };
      copies.setProject(mapping);
    }
    return {
      id: mapping.boardId ?? projectId,
      title: project.title,
      remote: mapping.remote,
      remoteUrl: mapping.remoteUrl,
    };
  };

  /** A held task's state as this runner logs it: with what it read of the task's pull requests. */
  const stateOf = (task: TaskRecord): TaskState => readTaskState(repos, task, { prSnapshots: true });

  /** What was last logged of a task, as one text: a write that leaves it the same logs nothing. */
  const loggedText = (state: TaskState, usage: readonly CopiedUsage[]): string =>
    `${JSON.stringify(state)}\n${JSON.stringify(usage)}`;

  /** The approval an agent here has started under, as the board is told it; undefined without the gate. */
  const begunOf = ({ approval }: TaskRecord): string | null | undefined =>
    repos.gated() ? (approval?.begun ? approval.at : null) : undefined;

  /** Logs what this write changed on held tasks, and takes a task made here as a held one. */
  const logChanges = (marks: WriteMarks): void => {
    const roles = copies.forTasks(marks.tasks);
    for (const id of marks.tasks) {
      const copy = roles.get(id);
      if (copy?.role === "reference") continue;
      const task = repos.tasks.getAny(id);
      if (!task) continue;
      const state = stateOf(task);
      const usage = deps.usageOf(id);
      const json = loggedText(state, usage);
      const events = repos.logbook.after(id, copy?.lastEventId ?? 0);
      if (!copy) {
        const references = repos.tasks.getMany(referencedIds(task, state)).map(referenceOf);
        append("created", id, {
          identity: identityOf(task),
          project: copiedProject(task.projectId),
          epicId: task.parentId,
          state,
          events: events.map(copiedEvent),
          usage,
          references,
        });
      } else if (json !== copy.loggedState || events.length > 0 || forced.has(id)) {
        append("state", id, { state, events: events.map(copiedEvent), usage, begun: begunOf(task) });
      } else continue;
      forced.delete(id);
      copies.upsert({
        taskId: id,
        role: "held",
        lastEventId: events.at(-1)?.id ?? copy?.lastEventId ?? 0,
        loggedState: json,
        createdAt: copy?.createdAt ?? core.now().toISOString(),
      });
    }
  };

  if (deps.logs) {
    core.beforeCommit(logChanges);
    core.afterCommit(() => {
      if (!appended) return;
      appended = false;
      for (const listener of listeners) listener();
    });
  }

  /** Keeps the tasks a held one points at, as rows nothing here changes. A task held here is left as it is. */
  const upsertReferences = (references: readonly TaskReference[], projectId: string): void => {
    const now = core.now().toISOString();
    for (const ref of references) {
      const existing = repos.tasks.getAny(ref.id);
      const role = copies.get(ref.id)?.role;
      if (existing && role !== "reference") continue;
      const shown = {
        title: ref.title,
        status: ref.status,
        archivedAt: ref.archived ? (existing?.archivedAt ?? now) : null,
        delivery: ref.delivery ?? null,
        integrationBranch: ref.integrationBranch ?? null,
        updatedAt: now,
      };
      if (existing) repos.tasks.update({ ...existing, ...shown });
      else {
        repos.tasks.insert({
          ...blankTask(ref.id, ref.number, ref.numberPrefix, projectId, now),
          kind: ref.kind,
          ...shown,
          position: positionAmong(repos.tasks.lane(projectId, ref.status), {}),
        });
      }
      copies.upsert({ taskId: ref.id, role: "reference", lastEventId: 0, loggedState: null, createdAt: now });
    }
  };

  /** Drops the references no held task points at any more. */
  const dropLooseReferences = (fx: Effects): void => {
    for (const id of copies.looseReferences()) {
      repos.tasks.delete(id);
      fx.taskDeleted(id);
    }
  };

  /** The service call an edit names, with its arguments as the board made it. */
  const dispatch = (request: HeldEditRequest): void => {
    const { tasks, plans, links, attention, reviews, sail, taskSessions } = deps.services();
    // The arguments were this version's own on the board; an edit this runner can't make sense of throws and is
    // refused like any other.
    const call = (fn: (...args: never[]) => unknown): void => void fn(...(request.args as never[]));
    switch (request.op) {
      case "tasks.update":
        return call(tasks.update.bind(tasks));
      case "tasks.move":
        return call(tasks.move.bind(tasks));
      case "tasks.close":
        return call(tasks.close.bind(tasks));
      case "tasks.addNote":
        return call(tasks.addNote.bind(tasks));
      case "plans.setPlan":
        return call(plans.setPlan.bind(plans));
      case "plans.updatePlan":
        return call(plans.updatePlan.bind(plans));
      case "plans.addPhase":
        return call(plans.addPhase.bind(plans));
      case "plans.updatePhase":
        return call(plans.updatePhase.bind(plans));
      case "plans.deletePhase":
        return call(plans.deletePhase.bind(plans));
      case "plans.addSteps":
        return call(plans.addSteps.bind(plans));
      case "plans.updateStep":
        return call(plans.updateStep.bind(plans));
      case "plans.moveStep":
        return call(plans.moveStep.bind(plans));
      case "plans.deleteStep":
        return call(plans.deleteStep.bind(plans));
      case "links.add":
        return call(links.add.bind(links));
      case "links.remove":
        return call(links.remove.bind(links));
      case "links.unlink":
        return call(links.unlink.bind(links));
      case "attention.request":
        return call(attention.request.bind(attention));
      case "attention.clear":
        return call(attention.clear.bind(attention));
      case "reviews.openRound":
        return call(reviews.openRound.bind(reviews));
      case "reviews.submit":
        return call(reviews.submit.bind(reviews));
      case "reviews.resolveFinding":
        return call(reviews.resolveFinding.bind(reviews));
      case "sail.retry":
        return call(sail.retry.bind(sail));
      case "sail.dismiss":
        return call(sail.dismiss.bind(sail));
      case "approvals.changed":
        // The request's `approval` says it.
        return;
      case "taskSessions.request": {
        // The board named its own project; here the task is in this machine's copy of it.
        const [input] = request.args as [RequestTaskSessionInput];
        const projectId = repos.tasks.getAny(request.taskId)!.projectId;
        const boardId = copies.project(projectId)?.boardId;
        if (boardId && boardId !== input.projectId) {
          throw new AppError("CONFLICT", "The task is in another project on this machine");
        }
        return void taskSessions.request({ ...input, taskId: request.taskId, projectId });
      }
    }
  };

  /** Remembers an edit's outcome inside the write that made it, so one sent again gets the same answer. */
  const recordEdit = (id: string, applied: boolean, error: string | null): HeldEditResult => {
    // The entry this write logs is the first after the head as it stands: the one that carries the outcome.
    const result = { applied, error, head: copies.head() + 1 };
    copies.recordEdit({ id, ...result }, core.now().toISOString());
    copies.pruneEdits(new Date(core.now().getTime() - EDIT_MEMORY_MS).toISOString());
    return result;
  };

  /** Refuses an edit, logging the task's state all the same when it is held, so the board puts back what it showed. */
  const refuse = (id: string, taskId: string, reason: string): HeldEditResult => {
    const prior = copies.appliedEdit(id);
    if (prior) return { applied: prior.applied, error: prior.error, head: prior.head };
    const held = copies.get(taskId)?.role === "held";
    if (held) forced.add(taskId);
    return core.write((fx) => {
      if (held) fx.detail(taskId);
      const result = recordEdit(id, false, reason);
      // Nothing is logged for a task not held here: the outcome is at the head as it stands.
      return held ? result : { ...result, head: copies.head() };
    });
  };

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

  /** The runner's project rooted at `folder`, if it has one (not one whose folder merely holds it). */
  const projectAt = (folder: string): Project | null => {
    try {
      const found = deps.projects.resolve({ workspacePath: folder });
      return found.workspaceRoot === folder ? found : null;
    } catch {
      return null;
    }
  };

  const service: WorkingCopiesService = {
    role: (taskId) => copies.get(taskId)?.role ?? null,
    heldIds: () => copies.heldIds(),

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

    carried(carried) {
      const project =
        carried.project.remote === null ? service.folderProject(carried.project) : service.projectFor(carried.project);
      if (!project?.workspaceRoot) {
        const machine = deps.services().settings.get().machineName;
        throw new AppError(
          "CONFLICT",
          `${carried.project.title} isn't set up on ${machine}: choose its folder under Settings › Fleet`,
        );
      }
      return { ...carried.task, projectId: project.id };
    },

    folderProject(project) {
      const mapping = copies.projectFor(project.id, project.remote);
      const known = mapping ? deps.projects.get(mapping.projectId) : null;
      const folder = project.folder ?? null;
      if (!folder) return known ?? adopt(project, null);
      if (!existsSync(folder)) {
        const machine = deps.services().settings.get().machineName;
        throw new AppError("CONFLICT", `${project.title}'s folder on ${machine}, ${folder}, isn't there any more`);
      }
      if (known?.workspaceRoot === folder) return known;
      return core.write(() => {
        // The runner's project at exactly that folder, never one whose folder merely holds it: resolving `/notes/drafts`
        // would find `/notes`, another of the board's projects, and the two would take turns with its folder.
        const existing = projectAt(folder);
        const owner = existing ? copies.project(existing.id) : null;
        if (owner?.boardId && owner.boardId !== project.id) {
          const machine = deps.services().settings.get().machineName;
          throw new AppError("CONFLICT", `${folder} is already another project's folder on ${machine}`);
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

    setCheckout(project, folder, machineName) {
      return core.write(() => {
        const mapping = ownMapping(project);
        const machine = machineName || deps.services().settings.get().machineName;
        // A project of this runner's already at that folder: one an agent made there, or another of the board's.
        const existing = projectAt(folder);
        const owner = existing ? copies.project(existing.id) : null;
        if (owner?.boardId && owner.boardId !== project.id) {
          throw new AppError("CONFLICT", `That folder is already the checkout of another project on ${machine}`);
        }
        if (mapping) {
          const held = copies.heldIds().filter((id) => repos.tasks.getAny(id)?.projectId === mapping.projectId);
          if (held.length > 0) {
            throw new AppError(
              "CONFLICT",
              `${machine} holds ${held.length === 1 ? "a task" : `${held.length} tasks`} of ${project.title}; take ${held.length === 1 ? "it" : "them"} back before choosing another folder`,
            );
          }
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
        const held = copies.heldIds().flatMap((id) => {
          const task = repos.tasks.getAny(id);
          return task?.projectId === mapping.projectId ? [taskLabel(task)] : [];
        });
        if (held.length > 0) {
          throw new AppError(
            "CONFLICT",
            `${machine} holds ${held.join(", ")} of ${title}, so it keeps the project's folder for now`,
          );
        }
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
        // A task still in it (none is held, and references go with the last task pointing at them) is kept: only its
        // folder goes, so no path finds it.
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

    accept(request, project) {
      return core.write((fx) => {
        const { identity, state } = request;
        const now = core.now().toISOString();
        upsertReferences(request.references, project.id);
        const epic = request.epicId ? repos.tasks.getAny(request.epicId) : null;
        const existing = repos.tasks.getAny(identity.id);
        const base: TaskRecord = existing ?? {
          ...blankTask(identity.id, identity.number, identity.numberPrefix, project.id, now),
          kind: identity.kind,
          createdBy: identity.createdBy,
          createdAt: identity.createdAt,
          title: state.task.title,
          status: state.task.status,
          position: positionAmong(repos.tasks.lane(project.id, state.task.status), {}),
        };
        if (!existing) repos.tasks.insert(base);
        const saved = writeTaskState(
          repos,
          { ...base, projectId: project.id, parentId: epic?.kind === "epic" ? epic.id : null, deletedAt: null },
          state,
          { blocks: true, actor: BOARD_ACTOR },
        );
        // The board's word on the task, activity included: a copy left here from a hold the board ended by force
        // is replaced, not added to.
        if (existing) repos.logbook.deleteForTask(saved.id);
        for (const event of request.events) {
          repos.logbook.append(saved.id, event.at, event.actor, event.type, event.payload);
        }
        // What Sail did on the task so far, as history the engine here counts (a head already reviewed, rounds
        // used). Not logged back: the board has them.
        for (const run of request.runs ?? []) {
          const here = repos.sailRuns.get(run.id);
          // Sent here before the task was held (ADR 0032): kept as this machine's, now by the work it did, so its Sail
          // doesn't do it again.
          if (here?.dedupeKey.startsWith(ADOPTED_PREFIX) && here.taskId === null) {
            if (repos.sailRuns.exists(run.automation, run.dedupeKey, run.dryRun)) continue;
            repos.sailRuns.update({ ...here, taskId: saved.id, projectId: project.id, dedupeKey: run.dedupeKey });
            continue;
          }
          if (here || repos.sailRuns.exists(run.automation, run.dedupeKey, run.dryRun)) {
            continue;
          }
          repos.sailRuns.insert({
            ...run,
            taskId: saved.id,
            projectId: project.id,
            machine: BOARD_HISTORY,
            sentTo: null,
          });
        }
        copies.upsert({
          taskId: saved.id,
          role: "held",
          lastEventId: repos.logbook.lastId(),
          loggedState: loggedText(stateOf(saved), deps.usageOf(saved.id)),
          createdAt: now,
        });
        copies.deleteState(leavingKey(saved.id));
        if (request.goAhead) copies.setState(goAheadKey(saved.id), "ask");
        else copies.deleteState(goAheadKey(saved.id));
        if (request.approval !== undefined) {
          copies.setState(GATED_STATE, "1");
          deps.services().approvals.fromBoard(saved.id, request.approval, { handedOver: true });
        }
        fx.task(saved.id);
        return { head: copies.head() };
      });
    },

    release(taskId, handBack) {
      core.write((fx) => {
        const copy = copies.get(taskId);
        const task = repos.tasks.getAny(taskId);
        if (copy?.role !== "held" || !task) return;
        const events = repos.logbook.after(taskId, copy.lastEventId);
        append("released", taskId, {
          state: stateOf(task),
          events: events.map(copiedEvent),
          usage: deps.usageOf(taskId),
          begun: begunOf(task),
          ...(handBack ? { handBack } : {}),
        });
        // Another held task may still point at it (its blocker, say): then it stays, as a reference.
        copies.upsert({ ...copy, role: "reference", loggedState: null });
        copies.deleteState(leavingKey(taskId));
        copies.deleteState(goAheadKey(taskId));
        // A session asked for here that hasn't run is the board's again (taskSessions.takeBack).
        repos.taskSessionRequests.dropWaiting(taskId, core.now().toISOString(), "the task went back to the board");
        dropLooseReferences(fx);
        if (repos.tasks.getAny(taskId)) fx.task(taskId);
      });
      // The board copies back images attached here after it reads the release, which may be a round later.
      if (!repos.tasks.getAny(taskId)) deps.services().attachments.keepFilesOf(taskId);
      return { head: copies.head() };
    },

    leaving: (taskId) => copies.state(leavingKey(taskId)) !== null,
    asksGoAhead: (taskId) => copies.state(goAheadKey(taskId)) !== null,
    goAheadGiven: (taskId) => core.write(() => copies.deleteState(goAheadKey(taskId))),
    setLeaving(taskId, leaving) {
      core.write(() => {
        if (!leaving) copies.deleteState(leavingKey(taskId));
        else if (copies.state(leavingKey(taskId)) === null) copies.setState(leavingKey(taskId), STILL_GOING);
      });
    },
    gaveUp(taskId) {
      const stored = copies.state(leavingKey(taskId));
      return stored === null || stored === STILL_GOING ? null : GaveUp.parse(JSON.parse(stored));
    },
    setGaveUp(taskId, report) {
      core.write(() => copies.setState(leavingKey(taskId), JSON.stringify(report)));
    },

    forked(taskId, branch, fork) {
      core.write((fx) => {
        const task = repos.tasks.getAny(taskId);
        if (copies.get(taskId)?.role !== "held" || !task) return;
        const retired = [...new Set([...(task.workingBranch?.retired ?? []), ...branch.retired])];
        repos.tasks.update({ ...task, workingBranch: { ...branch, retired } });
        const dropped = branch.name
          ? repos.links
              .forTasks([taskId])
              .filter(
                (row) =>
                  row.kind === "pr" &&
                  fork.pullRequests.some((pr) => pr.linkId === row.id && pr.branch === branch.from),
              )
          : [];
        for (const row of dropped) repos.links.delete(row.id);
        fx.log(taskId, BOARD_ACTOR, "branch_forked", {
          machine: fork.from,
          branch: branch.name,
          from: branch.from,
          base: branch.base,
          ...(dropped.length > 0 ? { pullRequests: dropped.map((row) => row.url) } : {}),
        });
        fx.task(taskId);
      });
      return copies.head();
    },

    read: (entryId) =>
      new Promise((resolve) => {
        readers.push({ entryId, resolve });
      }),

    settingsRevision: () => repos.workingCopies.state(SETTINGS_REVISION_KEY),
    setSettingsRevision(revision) {
      if (revision === null) repos.workingCopies.deleteState(SETTINGS_REVISION_KEY);
      else repos.workingCopies.setState(SETTINGS_REVISION_KEY, revision);
    },
    changes(after, boardEpoch) {
      const own = epoch();
      const from = boardEpoch === own ? after : 0;
      if (from > 0) core.write(() => copies.dropThrough(from));
      const held = copies.heldIds();
      for (const reader of readers.splice(0)) {
        if (reader.entryId <= from) reader.resolve();
        else readers.push(reader);
      }
      return {
        epoch: own,
        head: copies.head(),
        entries: copies.entriesAfter(from, ENTRIES_PER_READ),
        held,
        leaving: held.filter((id) => copies.state(leavingKey(id)) !== null),
      };
    },

    refuseEdit: (id, taskId, reason) => refuse(id, taskId, reason),

    applyEdit(request) {
      const prior = copies.appliedEdit(request.id);
      if (prior) return { applied: prior.applied, error: prior.error, head: prior.head };
      const record = (applied: boolean, error: string | null) => recordEdit(request.id, applied, error);
      if (copies.get(request.taskId)?.role !== "held") {
        return refuse(request.id, request.taskId, "The machine no longer holds the task");
      }
      forced.add(request.taskId);
      try {
        return core.write((fx) => {
          const task = repos.tasks.getAny(request.taskId)!;
          upsertReferences(request.references, task.projectId);
          applying += 1;
          try {
            core.withIds(request.ids, () => dispatch(request));
          } finally {
            applying -= 1;
          }
          if (request.approval !== undefined) deps.services().approvals.fromBoard(request.taskId, request.approval);
          fx.detail(request.taskId);
          return record(true, null);
        });
      } catch (error) {
        // Refused as the task stands here (the agent got there first, say). The state is logged all the same, so
        // the board puts back what it showed.
        const message = error instanceof AppError ? error.message : "The machine couldn't apply the edit";
        if (!(error instanceof AppError)) console.error("[working-copies] edit failed", error);
        return refuse(request.id, request.taskId, message);
      }
    },

    setNumbering(prefix, counter) {
      if (copies.state("prefix") === prefix && repos.tasks.machineCounter(prefix) >= counter) return;
      core.write(() => {
        copies.setState("prefix", prefix);
        repos.tasks.raiseMachineCounter(prefix, counter);
      });
    },

    offerNumber: (number) => void numberPool.push(number),

    nextNumber() {
      const offered = numberPool.shift();
      if (offered !== undefined) return { prefix: "", number: offered };
      const prefix = copies.state("prefix");
      if (!prefix) {
        throw new AppError(
          "CONFLICT",
          "This machine isn't connected to a board yet, so it has no numbers to give a new task. Connect it first.",
        );
      }
      return { prefix, number: repos.tasks.nextMachineNumber(prefix) };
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

    refreshReferences({ references, epics }) {
      return core.write((fx) => {
        const held = copies.heldIds().flatMap((id) => repos.tasks.getAny(id) ?? []);
        for (const ref of references) {
          if (copies.get(ref.id)?.role !== "reference") continue;
          const before = repos.tasks.getAny(ref.id);
          if (!before) continue;
          upsertReferences([ref], before.projectId);
          if (before.status !== ref.status || before.title !== ref.title) fx.task(ref.id);
          // The tasks it blocks see their blocker change.
          for (const r of repos.relations.allFor([ref.id])) if (r.blockerId === ref.id) fx.task(r.blockedId);
          // The epic's tasks take their branch from it.
          const branchOf = (epic: Pick<TaskReference, "delivery" | "integrationBranch">) =>
            epic.delivery === "integration" ? (epic.integrationBranch ?? null) : null;
          if (branchOf(before) !== branchOf(ref)) {
            for (const task of held) if (task.parentId === ref.id) fx.task(task.id);
          }
        }
        if (!epics) return false;
        const byId = new Map(references.map((ref) => [ref.id, ref]));
        let moved = false;
        for (const task of held) {
          const epicId = epics[task.id];
          // Not named: handed over since the board made the list, or made here and not on the board yet.
          if (epicId === undefined || epicId === task.parentId) continue;
          const ref = epicId ? byId.get(epicId) : undefined;
          if (ref) upsertReferences([ref], task.projectId);
          const epic = epicId ? repos.tasks.getAny(epicId) : null;
          const parentId = epic?.kind === "epic" ? epic.id : null;
          if (parentId === task.parentId) continue;
          repos.tasks.update({ ...task, parentId });
          // Nothing is logged for it: the state doesn't carry the epic, which the board knows already.
          fx.task(task.id);
          moved = true;
        }
        if (moved) dropLooseReferences(fx);
        return moved;
      });
    },

    logNotice(input) {
      if (!deps.logs || applying > 0) return;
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
      if (!deps.logs || applying > 0) return;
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

/** The sentence a runner refuses a change to a task it only refers to with. */
export const notHeldHere = (task: Pick<TaskRecord, "number" | "numberPrefix">): AppError =>
  new AppError(
    "CONFLICT",
    `${taskLabel(task)} isn't held by this machine, so it can't be changed here; only the tasks handed to it can.`,
  );
