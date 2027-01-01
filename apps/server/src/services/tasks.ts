import type { UsageService } from "./usage.ts";
import {
  awaitsGo,
  yesPassedOn,
  taskLabel,
  deriveEpicRollup,
  deriveEpicStatus,
  findTicketKeys,
  normalizeLabel,
  parseImportSource,
  overrideValue,
  parseTaskNumberRef,
  taskNumberValue,
  sameModelChoice,
  sameTaskOperationModels,
  applyTaskOperationModels,
  resolutionNeedsTask,
  startedEpicTasks,
  taskTarget,
  type TaskTarget,
  type PlanInput,
  type NotMerging,
  type TaskDetail,
  type TaskSummary,
  RUN_HERE,
  ANY_MACHINE,
  isPickedByBoard,
  machineListOf,
  machineListPhrase,
  goesAtPick,
  notStartedYet,
  runOnLocked,
  movedAwayMessage,
  type MovedAwayNow,
  SAIL_REVIEW_PRS,
  notSignedOff,
  requestsMade,
  signOffKey,
  signedOffOn,
  type SailRun,
  type SignOff,
  type SignOffRequest,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { nowIso } from "../db/database.ts";
import type { Repos } from "../db/repos/index.ts";
import { toLink } from "../db/repos/links.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { AppError, deletedError, notFound, planRequired } from "../errors.ts";
import { pointerOf } from "../projectMoves/pointers.ts";
import { searchDescriptions } from "./descriptionSearch.ts";
import { positionAmong, type Core, type Effects } from "./core.ts";
import { withSuggestedModel, type PlansModule } from "./plans.ts";
import { assembleSummaries, epicMergeOf, listTasks, readSummaries, taskRef, type AssembledTask } from "./summaries.ts";
import { approveEpicMachine, type ApprovalsService } from "./approvals.ts";
import { actsAsOwner, isOwner } from "./requester.ts";
import type { AttachmentsService } from "./attachments.ts";
import type { ImportsModule } from "./imports.ts";
import type { LabelsModule } from "./labels.ts";
import { classifyLinkInput, type LinksModule } from "./links.ts";
import { assertTargetBranch, assertTargetName, projectsOfRepository, targetFieldsOf, taskOnBranch } from "./targets.ts";
import { endQuietNotice, type NotificationsService } from "./notifications.ts";
import { inPieces } from "../pieces.ts";
import type { RelationsModule } from "./relations.ts";
import type { CloseInput, ProjectsService, ReviewsService, SettingsService, TaskQuery, TasksService } from "./types.ts";

const DETAIL_EVENT_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** As far back as a task's reviews are read, as Review PRs reads them. */
const REVIEW_RUNS_READ = 500;
/** Who the scheduled purge acts as in the logs of tasks that pointed at a purged one. */
const PURGE_ACTOR = "trash";
const EPIC_SAIL_MESSAGE = "An epic isn't started by Sail; flag its tasks instead";
const EPIC_DUE_DATE_MESSAGE = "An epic has no due date; set it on its tasks instead";
const EPIC_PRIORITY_MESSAGE = "An epic has no card to put in the priority lane; mark its tasks instead";
const EPIC_AUTO_MERGE_MESSAGE = "An epic has no pull request of its own to merge; flag its tasks instead";
const EPIC_MOCKUP_MESSAGE = "An epic has no work of its own to show a mockup of; set it on its tasks instead";
const EPIC_MANUAL_MESSAGE = "An epic can't be a manual task; mark its tasks instead";
const EPIC_TARGET_MESSAGE =
  "An epic has no target branch of its own; choose the branch it is delivered through, or set one on its tasks";
const MANUAL_TARGET_MESSAGE = "A manual task has no work to go into a branch; make it a code task first";
const MANUAL_SAIL_MESSAGE = "A manual task is for people, so Sail never starts it; make it a code task first";
const MANUAL_AUTO_MERGE_MESSAGE = "A manual task has no pull request to merge; make it a code task first";
const MANUAL_MOCKUP_MESSAGE = "A manual task has no agent to make a mockup; make it a code task first";
const MOCKUP_OR_MERGE_MESSAGE =
  "A task that shows a mockup first doesn't merge without the user: set one of autoMerge and mockupFirst, not both";

/** Case-insensitive text match over title, description, "#number", ticket keys and labels. */
export function matchesQuery({ record, summary }: AssembledTask, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (parseTaskNumberRef(q).some((n) => n.number === record.number && n.prefix === record.numberPrefix)) return true;
  const haystack = [
    record.title,
    record.description ?? "",
    taskLabel(record),
    ...summary.links.flatMap((l) => (l.kind === "ticket" ? [l.ref.key] : [])),
    ...summary.labels,
  ];
  return haystack.some((text) => text.toLowerCase().includes(q));
}

/**
 * The time to store as a task's `statusChangedAt`: `now`, or a millisecond past its latest Sail flag when that
 * is not earlier. A flag stands only until the task changes status, and the two are told apart by their times, so a
 * run that fails and a move in the same millisecond must not tie (the flag would outlive the move).
 */
function statusChangeTime(repos: Repos, taskId: string, now: string): string {
  const flagged = repos.sailRuns.latestFlaggedAt(taskId);
  return flagged !== null && flagged >= now ? new Date(Date.parse(flagged) + 1).toISOString() : now;
}

/**
 * Re-derives an epic's status from its children (see deriveEpicStatus) and marks its card changed, since the
 * roll-up may have moved. An integration epic whose branch hasn't merged into the default branch stays in Review
 * once its tasks are done. Call inside the write after any change to a child's status, epic, project or archive
 * state, and to the epic's delivery, its PR links or their merge. A no-op for an id that isn't an epic.
 *
 * A closed epic (one with a resolution) stays in Done until it has an unarchived task that isn't done, and then
 * reopens by itself: its resolution is cleared and it derives as usual. `reopen` clears it regardless, for Reopen.
 */
export function syncEpicStatus(
  repos: Repos,
  epicId: string,
  actor: string,
  fx: Effects,
  opts: { reopen?: boolean } = {},
): void {
  let epic = repos.tasks.get(epicId);
  if (!epic || epic.kind !== "epic") return;
  fx.task(epicId);
  // An archived epic keeps the status it left with (Done), so a task of it archived later can't move it (reopening or
  // unarchiving one unarchives the epic first, see unarchiveEpicFor). Its card is still republished: the roll-up may
  // have changed.
  if (epic.archivedAt !== null) return;
  const children = repos.tasks.childrenOf([epicId]).filter((c) => c.archivedAt === null);
  let clearedResolution: string | null = null;
  if (epic.resolution !== null) {
    // Closed by hand: Done whatever its tasks add up to, until one of them is open work again.
    if (!opts.reopen && children.every((c) => c.status === "done")) return;
    clearedResolution = epic.resolution;
    if (epic.resolvedByTaskId) fx.detail(epic.resolvedByTaskId);
    epic = { ...epic, resolution: null, resolvedByTaskId: null, updatedAt: nowIso() };
    repos.tasks.update(epic);
  }
  const rollup = deriveEpicRollup(children);
  // A merge marked by hand was for the branch as it stood: once a task is open again (reopened, or a new one added), the
  // mark no longer covers the epic's work, so the epic waits for a merge again when its tasks finish.
  if (epic.integrationMergedAt !== null && deriveEpicStatus(rollup) !== "done") {
    epic = { ...epic, integrationMergedAt: null };
    repos.tasks.update(epic);
  }
  const merge = epicMergeOf(repos, epic, repos.links.forTasks([epicId]).map(toLink));
  const status = deriveEpicStatus(rollup, merge !== null && !merge.merged);
  // Reopened, by hand or by its tasks: the log says so even when the tasks still add up to Done.
  const reopened =
    clearedResolution !== null ? { clearedResolution, ...(opts.reopen ? {} : { fromChildren: true }) } : null;
  if (status === epic.status) {
    if (reopened) fx.log(epicId, actor, "status_changed", { from: epic.status, to: status, ...reopened });
    return;
  }
  const now = nowIso();
  const lane = repos.tasks.lane(epic.projectId, status).filter((t) => t.id !== epic.id);
  repos.tasks.update({
    ...epic,
    status,
    position: positionAmong(lane, {}),
    updatedAt: now,
    statusChangedAt: statusChangeTime(repos, epicId, now),
    // A finished epic no longer asks, the same as a finished task (move and close clear it).
    ...(status === "done" ? { attentionRequest: null } : {}),
  });
  // Done through the branch merging, not just the tasks finishing: the log says how the board knew.
  const mergedBy =
    status === "done" && merge?.merged
      ? merge.by === "pr" && merge.pr
        ? { mergedPr: `${merge.pr.repo}#${merge.pr.number}` }
        : { markedMerged: true }
      : {};
  fx.log(epicId, actor, "status_changed", {
    from: epic.status,
    to: status,
    ...(reopened ?? { fromChildren: true }),
    ...mergedBy,
  });
  if (status === "done" && epic.attentionRequest) fx.log(epicId, actor, "attention_cleared", { finished: true });
}

/** Task cards: creation, updates, moves between columns, notes. */
export function createTasksService(
  core: Core,
  deps: {
    projects: ProjectsService;
    plans: () => PlansModule;
    links: () => LinksModule;
    reviews: () => ReviewsService;
    labels: LabelsModule;
    settings: SettingsService;
    imports: () => ImportsModule;
    relations: () => RelationsModule;
    approvals: () => Pick<ApprovalsService, "forNew" | "ownerFlagged" | "trustedCaller">;
    attachments: AttachmentsService;
    /** Why Merge ready PRs isn't merging the task, for its detail; optional as `usage` is. */
    whyNotMerging?: (task: TaskSummary) => NotMerging | null;
    /** What reviewers ask the user to settle on its open pull requests (sail/signOffs.ts). */
    awaitsSignOff?: (task: TaskSummary) => SignOffRequest[];
    /** To mark read what told the user of a request they have signed off since. */
    notifications?: Pick<NotificationsService, "resolve">;
    /** Tokens of the task's sessions for its detail; optional so tests that build tasks alone needn't. */
    usage?: Pick<UsageService, "taskUsage">;
    /**
     * On a runner: the number for a task made there, in place of the board's counter (see
     * WorkingCopiesService.nextNumber).
     */
    numbering?: () => { prefix: string; number: number };
    /**
     * Where a task that moved to another board is now, followed across the server's boards; unset, this board's
     * own pointer says where it went.
     */
    whereIs?: (ref: string) => MovedAwayNow | null;
  },
): { service: TasksService; record: (id: string) => TaskRecord } {
  const { repos } = core;

  const record = (id: string): TaskRecord => {
    const task = repos.tasks.get(id);
    if (!task) throw missing(id);
    return task;
  };

  /** The task a reference names, in the trash or not: a uuid, or its number as "#42", "42", "#E7" or "E7". */
  const lookUp = (ref: string): TaskRecord | null => {
    const trimmed = ref.trim();
    return parseTaskNumberRef(trimmed).length > 0 ? repos.tasks.byNumberRefAny(trimmed) : repos.tasks.getAny(trimmed);
  };

  /** Not found, saying so when the task is in the trash: its number still belongs to it and to no other task. */
  const missing = (ref: string): AppError => {
    const trashed = lookUp(ref);
    if (trashed?.deletedAt) return deletedError(trashed);
    // A number or id of a task that went to another board: say where, so the caller can follow it.
    const moved = deps.whereIs ? deps.whereIs(ref) : pointerHere(ref);
    if (moved) return new AppError("NOT_FOUND", movedAwayMessage(moved), { movedAway: moved });
    return notFound("Task", ref.trim());
  };
  const pointerHere = (ref: string): MovedAwayNow | null => {
    const pointer = pointerOf(core.db, ref);
    return pointer ? { pointer, now: null } : null;
  };

  /** A task in the trash or not, by uuid or number; NOT_FOUND once it is purged. */
  const anyRecord = (ref: string): TaskRecord => {
    const task = lookUp(ref);
    if (!task) throw notFound("Task", ref.trim());
    return task;
  };

  /** A task in the trash, by uuid, "#42" or "42". */
  const trashedRecord = (ref: string): TaskRecord => {
    const task = anyRecord(ref);
    if (task.deletedAt === null) throw new AppError("VALIDATION", `${taskLabel(task)} is not in the trash`);
    return task;
  };

  const retentionDays = (): number => deps.settings.get().trashRetentionDays;

  /**
   * Moves one task to the trash inside a write, with the epic's tasks when `withTasks`. Returns the ids stamped. What
   * hides it is the stamp: every repo read skips it, so its relations, links, notifications and stats go with it,
   * and come back on restore. Only its epic and its loose children change, which a restore can't undo.
   */
  const trashIn = (task: TaskRecord, withTasks: boolean, at: string, actor: string, fx: Effects): string[] => {
    // Before stamping: once it is in the trash its relations are hidden, and these cards still show it.
    const neighbours = repos.relations.neighbours([task.id]);
    const resolved = repos.tasks.resolvedBy([task.id]);
    const children = task.kind === "epic" ? repos.tasks.childrenOf([task.id]) : [];
    const stamped = [task.id];
    repos.tasks.update({ ...task, deletedAt: at, updatedAt: at });
    fx.log(task.id, actor, "deleted", withTasks && children.length > 0 ? { tasks: children.length } : {});
    fx.taskDeleted(task.id);
    for (const child of children) {
      if (withTasks) {
        // The epic's stamp, so restoring the epic can tell them from tasks deleted on their own (see restoreIn).
        repos.tasks.update({ ...child, deletedAt: at, updatedAt: at });
        fx.log(child.id, actor, "deleted", { withEpic: task.number });
        fx.taskDeleted(child.id);
        stamped.push(child.id);
      } else {
        // Left loose for good: restoring the epic doesn't take them back.
        repos.tasks.update({ ...child, parentId: null, updatedAt: at });
        fx.log(child.id, actor, "epic_changed", { from: task.number, to: null, epicDeleted: true });
      }
    }
    for (const id of neighbours) fx.task(id);
    for (const r of resolved) fx.task(r.id);
    if (task.resolvedByTaskId) fx.detail(task.resolvedByTaskId);
    if (task.parentId) {
      fx.log(task.parentId, actor, "child_removed", { task: taskNumberValue(task), title: task.title, deleted: true });
      syncEpic(task.parentId, actor, fx);
    }
    return stamped;
  };

  /** Brings one trashed task back inside a write; an epic with the tasks deleted with it. Returns the ids restored. */
  const restoreIn = (task: TaskRecord, actor: string, fx: Effects, withEpic: TaskRecord | null = null): string[] => {
    const at = nowIso();
    // Back with the epic it was deleted with, or into its epic while that one is live, unarchived and in the same
    // project; otherwise it comes back loose.
    const epic = withEpic ?? (task.parentId ? repos.tasks.get(task.parentId) : null);
    const rejoin =
      epic !== null && epic.projectId === task.projectId && (withEpic !== null || epic.archivedAt === null);
    const next: TaskRecord = { ...task, deletedAt: null, updatedAt: at, parentId: rejoin ? epic.id : null };
    // Unarchived lanes are what positions are among; an archived task keeps its place, like unarchiving does.
    if (task.archivedAt === null) next.position = endOfLane(next);
    repos.tasks.update(next);
    fx.log(task.id, actor, "restored", withEpic ? { withEpic: withEpic.number } : {});
    if (task.parentId && !rejoin) {
      const from = repos.tasks.getAny(task.parentId);
      fx.log(task.id, actor, "epic_changed", { from: from?.number ?? null, to: null });
    }
    // The detail of a task closed against it lists it again.
    if (task.resolvedByTaskId) fx.detail(task.resolvedByTaskId);
    for (const r of repos.tasks.resolvedBy([task.id])) fx.task(r.id);
    // A notification of it may be unread again.
    fx.notificationsChanged();
    const restored = [task.id];
    if (task.kind === "epic" && task.deletedAt !== null) {
      for (const child of repos.tasks.trashedWith(task.id, task.deletedAt)) {
        restored.push(...restoreIn(child, actor, fx, next));
      }
    }
    if (rejoin && !withEpic) {
      fx.log(epic.id, actor, "child_added", { task: taskNumberValue(task), title: task.title, restored: true });
      syncEpic(epic.id, actor, fx);
    }
    if (task.kind === "epic") syncEpic(task.id, actor, fx);
    return restored;
  };

  /**
   * Removes one trashed task for good inside a write, with the tasks deleted with it if it is an epic. The cleanup a
   * delete used to do at once happens here, when the task is really gone. Returns the ids removed.
   */
  const purgeIn = (task: TaskRecord, actor: string, fx: Effects): string[] => {
    const removed: string[] = [];
    if (task.kind === "epic" && task.deletedAt !== null) {
      for (const child of repos.tasks.trashedWith(task.id, task.deletedAt)) removed.push(...purgeIn(child, actor, fx));
    }
    // Tasks closed against this one keep their resolution; their log records what they pointed at.
    for (const resolved of repos.tasks.resolvedBy([task.id])) {
      fx.log(resolved.id, actor, "resolver_deleted", { number: taskNumberValue(task), title: task.title });
    }
    // Tasks it blocks, or that block it, drop the relation with it; their logs say what went.
    deps.relations().noteDeletionIn(task, actor, fx);
    const usageLinks = repos.sessionUsage.linkedBy(task.id);
    repos.tasks.delete(task.id);
    // Its run rows went with it (ON DELETE CASCADE); its sessions no other task links go too (token-usage.md).
    repos.sessionUsage.deleteUnlinked(usageLinks);
    fx.taskDeleted(task.id);
    removed.push(task.id);
    return removed;
  };

  const assembleOne = (id: string): AssembledTask => assembleSummaries(repos, [record(id)]).get(id)!;

  const endOfLane = (task: Pick<TaskRecord, "id" | "projectId" | "status">): string =>
    positionAmong(
      repos.tasks.lane(task.projectId, task.status).filter((t) => t.id !== task.id),
      {},
    );

  // A key in the title is a strong signal, so it is linked outright, for the systems that ask for it. Keys in a
  // description are only hinted at (mcp/format.ts), since prose there gives too many false positives. Keys are found
  // with every system, so a key goes to the same system it would when pasted. links.add is idempotent.
  // A rename links only the keys the title didn't have, so a link someone removed isn't brought back by an edit that
  // leaves its key alone, and takes away the links the board added for keys that left the title. Links added on
  // request stay.
  const linkTitleKeys = (taskId: string, title: string, actor: string, previousTitle?: string): void => {
    const systems = deps.settings.get().ticketSystems;
    const keys = findTicketKeys(title, systems);
    const before = new Set(findTicketKeys(previousTitle, systems).map((r) => `${r.system}:${r.key}`));
    for (const ref of keys) {
      if (before.has(`${ref.system}:${ref.key}`)) continue;
      if (systems.find((s) => s.id === ref.system)?.autoLink) {
        deps.links().service.add(taskId, { value: ref.key }, actor, { auto: true });
      }
    }
    if (previousTitle !== undefined) deps.links().service.removeAutoTickets(taskId, keys, actor);
  };

  /** Validates the resolution/by-task pairing for `close` and returns the by-task, if any. */
  const closingTask = (task: TaskRecord, input: CloseInput): TaskRecord | null => {
    if (!resolutionNeedsTask(input.resolution)) {
      if (input.byTaskId) throw new AppError("VALIDATION", "A task closed as won't do cannot point at another task");
      return null;
    }
    if (!input.byTaskId) {
      throw new AppError("VALIDATION", `Closing as ${input.resolution} needs the task that delivered it`);
    }
    const by = record(input.byTaskId);
    if (by.id === task.id) throw new AppError("VALIDATION", "A task cannot be resolved by itself");
    // Two tasks closed against each other would leave neither as the one that holds the work.
    if (by.resolvedByTaskId === task.id) {
      throw new AppError(
        "VALIDATION",
        `${taskLabel(by)} is already closed against ${taskLabel(task)}; reopen it first`,
      );
    }
    return by;
  };

  /** The epic `ref` names, checked as a home for a task in `projectId`. */
  const epicFor = (ref: string, projectId: string): TaskRecord => {
    const epic = record(service.resolveId(ref));
    if (epic.kind !== "epic") throw new AppError("VALIDATION", `${taskLabel(epic)} is not an epic`);
    if (epic.archivedAt !== null)
      throw new AppError("VALIDATION", `Epic ${taskLabel(epic)} is archived; unarchive it first`);
    if (epic.projectId !== projectId) {
      throw new AppError(
        "VALIDATION",
        `Epic ${taskLabel(epic)} is in another project; a task and its epic share a project`,
      );
    }
    return epic;
  };

  /** Whether two projects are of one repository, so that a branch of the one is the same branch in the other. */
  const sameRepository = (a: string, b: string): boolean => {
    const [one, other] = [a, b].map((id) => repos.projects.get(id)?.repository ?? null);
    return a === b || (one !== null && one === other);
  };

  const isMove = (e: { type: string }): boolean => e.type === "status_changed" || e.type === "closed";

  /**
   * Whether work on the task may ever have begun, on a machine that hasn't said so yet too. Not only its status now:
   * an agent can move a task back to Planned, and that doesn't undo the work.
   */
  const isStarted = (task: TaskRecord): boolean => {
    if (task.kind === "epic") return false;
    // One closed instead of finished may never have been worked on: its log says.
    if (!notStartedYet(task.status) && !(task.status === "done" && task.resolution !== null)) return true;
    const log = repos.logbook.ofTypes([task.id], ["status_changed", "closed", "handed_over", "reassigned"]);
    const [moves, placed] = [log.filter(isMove), log.filter((e) => !isMove(e))];
    const atWork = (status: unknown) => status === "in_progress" || status === "review";
    if (moves.some((e) => atWork(e.payload.from) || atWork(e.payload.to))) return true;
    if (repos.holds.get(task.id) === null) return false;
    if (task.status !== "backlog") return true;
    // Held in Backlog, it is being planned there, which decides where it goes: unless it went there to be worked on and
    // was moved back since. The log says where it was as it went: what the move before says, else the one after.
    return placed.some((event) => {
      const before = moves.findLast((m) => m.id < event.id);
      const at = before ? before.payload.to : (moves.find((m) => m.id > event.id)?.payload.from ?? task.status);
      return at !== "backlog";
    });
  };

  const hasUnfinishedPr = (id: string): boolean =>
    repos.links
      .forTasks([id])
      .map(toLink)
      .some((l) => l.kind === "pr" && l.snapshot?.state !== "merged" && l.snapshot?.state !== "closed");

  /**
   * Refuses an agent's change of where a started task goes, however it comes about (its own target, its epic or its
   * project), into or out of a branch the board makes for an epic too: Sail merges into that one unasked. Another
   * repository's branches aren't the same ones, so a move there between projects' defaults is judged by the task's own
   * target alone, and refused once there is a pull request, which stays where it is.
   */
  const assertMayRetarget = (current: TaskRecord, next: TaskRecord): void => {
    if (!sameRepository(current.projectId, next.projectId) && isStarted(current) && hasUnfinishedPr(current.id)) {
      throw new AppError(
        "VALIDATION",
        `${taskLabel(current)} has started and has a pull request, so only the user can move it to a project of ` +
          "another repository, on the board",
      );
    }
    const [from, to] = [current, next].map((task) => taskTarget(targetFieldsOf(repos, task))) as [
      TaskTarget,
      TaskTarget,
    ];
    if (current.targetBranch === next.targetBranch) {
      const throughEpic = from.source === "epic" || to.source === "epic";
      if (from.branch === to.branch && (from.source === "epic") === (to.source === "epic")) return;
      if (!throughEpic && !sameRepository(current.projectId, next.projectId)) return;
    }
    if (!isStarted(current)) return;
    const epic = to.source === "epic" ? next.parentId : from.source === "epic" ? current.parentId : null;
    const named = epic ? record(epic) : null;
    throw afterStart(
      current,
      named ? `epic ${taskLabel(named)} is delivered through ${named.integrationBranch}` : undefined,
    );
  };

  const afterStart = (task: TaskRecord, why?: string): AppError =>
    new AppError(
      "VALIDATION",
      `${taskLabel(task)} has started, so only the user can change the branch it goes into, on the board` +
        (why ? ` (${why})` : ""),
    );

  const syncEpic = (epicId: string, actor: string, fx: Effects): void => syncEpicStatus(repos, epicId, actor, fx);

  /**
   * Archives an epic's unarchived `tasks` (all Done) along with it, stamped with the epic's `archivedAt` so
   * unarchiving the epic can tell them from tasks archived on their own (best effort: a task Auto-archive archived
   * one at a time later has its own stamp, so it stays archived). Not through `update`: that would re-derive
   * the epic from its remaining tasks, and archiving the last one drops it to Backlog.
   */
  const archiveWithEpic = (epic: TaskRecord, tasks: TaskRecord[], actor: string, fx: Effects): void => {
    for (const task of tasks) {
      repos.tasks.update({ ...task, archivedAt: epic.archivedAt, updatedAt: epic.updatedAt });
      fx.log(task.id, actor, "archived", { withEpic: epic.number });
      fx.task(task.id);
    }
  };

  /** Unarchives the tasks that were archived with `epic` (see archiveWithEpic) as it comes back. */
  const unarchiveWithEpic = (epic: TaskRecord, archivedAt: string, actor: string, fx: Effects): void => {
    for (const task of repos.tasks.childrenOf([epic.id]).filter((c) => c.archivedAt === archivedAt)) {
      const restored = { ...task, archivedAt: null, movedTo: null, updatedAt: epic.updatedAt };
      repos.tasks.update({ ...restored, position: endOfLane(restored) });
      fx.log(task.id, actor, "unarchived", { withEpic: epic.number });
      fx.task(task.id);
    }
  };

  /**
   * Unarchives `task`'s epic when it is archived, as the task comes back to open work (reopened out of Done, or
   * unarchived): left archived, the epic would hide while its task shows loose and still says "in epic #N". The
   * epic's other archived tasks stay archived. Call after saving the task and before syncing the epic, which then
   * re-derives the status from the tasks that are back.
   */
  const unarchiveEpicFor = (task: TaskRecord, reopened: boolean, actor: string, fx: Effects): void => {
    const epic = task.parentId ? repos.tasks.get(task.parentId) : undefined;
    if (!epic || epic.archivedAt === null) return;
    const restored = { ...epic, archivedAt: null, movedTo: null, updatedAt: nowIso() };
    repos.tasks.update({ ...restored, position: endOfLane(restored) });
    fx.log(epic.id, actor, "unarchived", { becauseTask: taskNumberValue(task), reopened });
  };

  /** Logs a task joining or leaving an epic on both sides. The caller saves the task and syncs both epics. */
  const logEpicChange = (
    task: TaskRecord,
    from: TaskRecord | null,
    to: TaskRecord | null,
    actor: string,
    fx: Effects,
  ) => {
    fx.log(task.id, actor, "epic_changed", { from: from?.number ?? null, to: to?.number ?? null });
    if (from) fx.log(from.id, actor, "child_removed", { task: taskNumberValue(task), title: task.title });
    if (to) fx.log(to.id, actor, "child_added", { task: taskNumberValue(task), title: task.title });
  };

  /** Every request the reviews of the task's unfinished pull requests have made, by pull request. */
  const askedOn = (id: string): Array<{ linkId: string; requests: string[] }> => {
    const runs = repos.sailRuns.forTask(id, REVIEW_RUNS_READ);
    return assembleOne(id).summary.links.flatMap((link) => {
      if (link.kind !== "pr" || link.snapshot?.state === "merged" || link.snapshot?.state === "closed") return [];
      const requests = requestsMade(runs, link.id);
      return requests.length ? [{ linkId: link.id, requests }] : [];
    });
  };

  /** Whether `asks` has this request, on the same pull request. */
  const hasRequest = (asks: readonly SignOffRequest[], { linkId, request }: SignOffRequest): boolean =>
    asks.some((a) => a.linkId === linkId && signOffKey(a.request) === signOffKey(request));

  /** The task's sign-offs with those the user gives now, inside their write: of the requests in `only`, or of all made. */
  const signedOffBy = (
    task: TaskRecord,
    only: readonly SignOffRequest[] | null,
    actor: string,
    fx: Effects,
  ): SignOff[] => {
    const at = nowIso();
    const given = askedOn(task.id).flatMap(({ linkId, requests }) =>
      notSignedOff(requests, signedOffOn(task.signOffs, linkId))
        .filter((request) => only === null || hasRequest(only, { linkId, request }))
        .map((request) => ({ linkId, request, by: actor, at })),
    );
    if (given.length) fx.log(task.id, actor, "signed_off", { requests: given.map((s) => s.request) });
    return [...task.signOffs, ...given];
  };

  /**
   * After a sign-off: a Review PRs flag that only said it waited for the user has its answer. One for anything else (a
   * give-up, a failed run) stands, and so does one while a request does.
   */
  const answered = (id: string): void => {
    // By what still waits, as the panel shows it: an earlier review may have asked what the newest no longer does.
    if (deps.awaitsSignOff?.(service.summary(id)).length) return;
    const standing = repos.sailRuns.forTask(id, REVIEW_RUNS_READ).filter((r) => r.needsAttention && !r.dismissedAt);
    const asks = (run: SailRun) =>
      run.automation === SAIL_REVIEW_PRS &&
      run.status === "succeeded" &&
      (run.output?.handoff === "needs_person" || run.output?.handoff === "fix");
    if (standing.length === 0 || !standing.every(asks)) return;
    core.write((fx) => {
      repos.sailRuns.dismissFlagged(id, nowIso());
      fx.sail();
      fx.task(id);
    });
    deps.notifications?.resolve({ taskId: id, kind: "sail_failed" });
  };

  const service: TasksService = {
    stamp: () => repos.changes(),
    summaries(query: TaskQuery = {}): TaskSummary[] {
      const records = query.includeArchived ? repos.tasks.list(query) : listTasks(repos, query);
      // A filter, not a label list: no cap, and a term that normalises to nothing just matches nothing.
      const labels = query.labels?.length ? query.labels.map(normalizeLabel) : null;
      return [...assembleSummaries(repos, records).values()]
        .filter((t) => !query.query || matchesQuery(t, query.query))
        .filter((t) => !labels || t.summary.labels.some((l) => labels.includes(l)))
        .filter((t) => !query.attentionOnly || t.summary.attention.length > 0)
        .filter((t) => !query.epicId || t.record.parentId === query.epicId)
        .map((t) => t.summary);
    },

    searchDescriptions: (search, { includeArchived = false } = {}) =>
      searchDescriptions(repos, includeArchived ? repos.tasks.list({ includeArchived }) : listTasks(repos), search),

    readAhead: () => inPieces(readSummaries(repos)),

    summary: (id) => assembleOne(id).summary,

    lastActivityAt: (id, exceptActors) => repos.logbook.lastAtExcept(id, exceptActors),

    detail(id): TaskDetail {
      const { record: task, summary, phases, reviews } = assembleOne(id);
      const notMerging = deps.whyNotMerging?.(summary);
      const awaitsSignOff = deps.awaitsSignOff?.(summary) ?? [];
      return {
        ...summary,
        description: task.description,
        planContext: task.planContext,
        phases,
        events: repos.logbook.recent(id, DETAIL_EVENT_LIMIT),
        children:
          task.kind === "epic"
            ? [...assembleSummaries(repos, repos.tasks.childrenOf([id])).values()].map((c) => c.summary)
            : [],
        resolves: repos.tasks
          .resolvedBy([id])
          .flatMap((t) => (t.resolution ? [{ ...taskRef(t)!, resolution: t.resolution }] : [])),
        reviews,
        usage: deps.usage?.taskUsage(id) ?? null,
        ...(notMerging ? { notMerging } : {}),
        ...(awaitsSignOff.length ? { awaitsSignOff } : {}),
      };
    },

    taskOnBranch: (branch, projectId) => taskRef(taskOnBranch(repos, branch, projectId) ?? undefined),

    syncEpics(actor, ids = repos.tasks.list({}).flatMap((t) => (t.kind === "epic" ? [t.id] : []))) {
      core.write((fx) => {
        for (const id of ids) syncEpic(id, actor, fx);
      });
    },

    resolveId(ref) {
      const task = lookUp(ref);
      if (!task || task.deletedAt !== null) throw missing(ref);
      return task.id;
    },

    create(input, opts = {}) {
      const id = core.write((fx) => {
        const project = deps.projects.get(input.projectId);
        const actor = input.actor ?? "user";
        const kind = input.kind ?? "task";
        if (kind === "epic" && input.plan) {
          throw new AppError("VALIDATION", "An epic has no plan; create its child tasks with plans instead");
        }
        if (kind === "epic" && input.epicId) throw new AppError("VALIDATION", "Epics don't nest; an epic has no epic");
        if (kind === "epic" && input.sail != null) throw new AppError("VALIDATION", EPIC_SAIL_MESSAGE);
        if (kind === "epic" && input.priority) throw new AppError("VALIDATION", EPIC_PRIORITY_MESSAGE);
        if (kind === "epic" && input.autoMerge != null) throw new AppError("VALIDATION", EPIC_AUTO_MERGE_MESSAGE);
        if (kind === "epic" && input.mockupFirst) throw new AppError("VALIDATION", EPIC_MOCKUP_MESSAGE);
        if (input.autoMerge && input.mockupFirst) throw new AppError("VALIDATION", MOCKUP_OR_MERGE_MESSAGE);
        if (kind === "epic" && input.manual) throw new AppError("VALIDATION", EPIC_MANUAL_MESSAGE);
        const manual = input.manual ?? false;
        if (manual && input.sail) throw new AppError("VALIDATION", MANUAL_SAIL_MESSAGE);
        if (manual && input.autoMerge) throw new AppError("VALIDATION", MANUAL_AUTO_MERGE_MESSAGE);
        if (manual && input.mockupFirst) throw new AppError("VALIDATION", MANUAL_MOCKUP_MESSAGE);
        if (kind === "epic" && input.targetBranch) throw new AppError("VALIDATION", EPIC_TARGET_MESSAGE);
        if (manual && input.targetBranch) throw new AppError("VALIDATION", MANUAL_TARGET_MESSAGE);
        if (input.targetBranch) assertTargetBranch(repos, input.targetBranch, project.id, null);
        if (kind === "epic" && input.sourceUrl) {
          throw new AppError("VALIDATION", "An epic can't be imported from an issue; give it a title");
        }
        const epic = input.epicId ? epicFor(input.epicId, project.id) : null;
        const systems = deps.settings.get().ticketSystems;
        const source = input.sourceUrl
          ? parseImportSource(
              input.sourceUrl,
              opts.ticketSystem ? systems.filter((t) => t.id === opts.ticketSystem) : systems,
            )
          : null;
        if (input.sourceUrl && !source) {
          throw new AppError(
            "VALIDATION",
            `Not a ticket key or URL of a configured ticket system, or a GitHub issue or milestone URL: ${input.sourceUrl}`,
          );
        }
        if (source && input.plan)
          throw new AppError("VALIDATION", "A task imported from an issue can't start with a plan");
        const title = input.title ?? source?.placeholder;
        if (!title) throw new AppError("VALIDATION", "A task needs a title");
        // An imported task takes its description from the issue, and only while it is still empty.
        const description = input.description?.trim() ? input.description : null;
        const plan: PlanInput | undefined = input.plan;
        const hasSteps = (plan?.phases ?? []).some((p) => p.steps.length > 0);
        const now = nowIso();
        const numbering = opts.number ?? deps.numbering?.() ?? { prefix: "", number: repos.tasks.nextNumber() };
        // A Trusted machine's tasks wait in Backlog for the owner to move them to Planned (ADR 0046).
        const wanted = input.status ?? (input.plan && hasSteps ? "planned" : "backlog");
        const status = wanted === "planned" && deps.approvals().trustedCaller() !== null ? "backlog" : wanted;
        if (status === "planned" && !hasSteps && !manual) {
          throw new AppError("VALIDATION", "A planned task needs a plan");
        }
        const task: TaskRecord = {
          id: randomUUID(),
          number: numbering.number,
          numberPrefix: numbering.prefix,
          projectId: project.id,
          kind,
          parentId: epic?.id ?? null,
          title,
          description,
          planContext: null,
          status,
          position: positionAmong(repos.tasks.lane(project.id, status), {}),
          archivedAt: null,
          createdBy: actor,
          createdAt: now,
          updatedAt: now,
          statusChangedAt: now,
          resolution: null,
          resolvedByTaskId: null,
          autoReview: null,
          reviewModel: null,
          prReviewers: null,
          operationModels: {},
          // A manual task's explicit Off is the same as Default, and it can't be flagged On (refused above).
          sail: manual ? null : (input.sail ?? null),
          autoMerge: manual ? null : (input.autoMerge ?? null),
          mockupFirst: input.mockupFirst ?? false,
          signOffs: [],
          priority: input.priority ?? false,
          manual,
          dueDate: null,
          attentionRequest: null,
          suggestedModel: null,
          delivery: null,
          integrationBranch: null,
          integrationBranchAdopted: false,
          targetBranch: input.targetBranch ?? null,
          integrationMergedAt: null,
          movedTo: null,
          movedFrom: null,
          deletedAt: null,
          runOn: null,
          ranOn: null,
          workingBranch: null,
          ...deps.approvals().forNew({ imports: input.sourceUrl ?? null, cameFrom: input.cameFrom }),
        };
        repos.tasks.insert(task);
        fx.log(task.id, actor, "created", {
          status,
          ...(kind === "epic" ? { kind } : {}),
          ...(manual ? { manual } : {}),
          ...(task.targetBranch ? { target: task.targetBranch } : {}),
          ...(epic ? { epic: epic.number } : {}),
        });
        if (epic) {
          fx.log(epic.id, actor, "child_added", { task: taskNumberValue(task), title: task.title });
          syncEpic(epic.id, actor, fx);
        }
        if (input.labels?.length) deps.labels.setIn(task.id, input.labels, actor, fx);
        if (plan) deps.plans().replacePlan(task, plan, actor, fx);
        if (input.blockedBy?.length) deps.relations().addBlockersIn(task.id, input.blockedBy, actor, fx);
        if (source) {
          deps.links().service.add(task.id, { value: source.url }, actor, { ticketSystem: opts.ticketSystem });
          deps.imports().beginIn(task.id, source, input.sourceUrl!, fx);
        }
        for (const link of input.links ?? []) {
          // No agent works on a manual task, so the session or thread creating it isn't linked (links.add refuses
          // one). Agents in T3 Code pass their thread on every create, a manual to-do for the user included.
          const linkKind = manual ? classifyLinkInput(link, deps.settings.get().ticketSystems).kind : null;
          if (linkKind === "t3_thread" || linkKind === "agent_session") continue;
          deps.links().service.add(task.id, link, actor);
        }
        // An imported task's placeholder title is its own key, already linked under the system it was read with: finding
        // it again with every system could add a second link under another one.
        if (!source || input.title !== undefined) linkTitleKeys(task.id, task.title, actor);
        // Images pasted into the new-task box were uploaded before the task existed.
        deps.attachments.claim(task.id, description);
        if (opts.runOn) service.setRunOn(task.id, opts.runOn, actor, { notSetUp: true });
        return task.id;
      });
      return service.detail(id);
    },

    createEpic(input, taskIds, actor) {
      // One write, so a task that can't join doesn't leave a half-filled epic behind.
      const id = core.write(() => {
        const epic = service.create({ ...input, kind: "epic", actor });
        for (const taskId of taskIds) service.update(taskId, { epicId: epic.id }, actor);
        return epic.id;
      });
      return service.detail(id);
    },

    makeEpic(id, actor) {
      return core.write((fx) => {
        const task = record(id);
        if (task.kind === "epic") return null;
        // What a task can have and an epic can't. A task fresh from a paste has none of these.
        const reason = task.parentId
          ? "it is in an epic, and epics don't nest"
          : repos.plans.phasesFor([id]).length > 0
            ? "it has a plan"
            : task.archivedAt !== null
              ? "it is archived"
              : task.resolution !== null
                ? "it is closed"
                : task.sail !== null
                  ? "it has a Sail flag"
                  : task.priority
                    ? "it is a priority"
                    : task.dueDate
                      ? "it has a due date"
                      : task.manual
                        ? "it is a manual task"
                        : task.targetBranch
                          ? "it has a target branch"
                          : null;
        if (reason) return reason;
        // The task's own machine isn't a choice for the tasks it will have: an epic's is set as one (ADR 0039).
        // Nor is when it checks with the user, which was picked for one task and may let its pull request merge without them.
        const mine = { runOn: null, autoMerge: null, mockupFirst: false };
        repos.tasks.update({ ...task, ...mine, kind: "epic", updatedAt: nowIso() });
        fx.log(id, actor, "became_epic", {});
        // The status now follows its tasks (none yet: Backlog).
        syncEpic(id, actor, fx);
        fx.task(id);
        return null;
      });
    },

    update(id, input, actor, opts = {}) {
      core.write((fx) => {
        const current = record(id);
        const now = nowIso();
        const next: TaskRecord = { ...current, updatedAt: now };
        const changed: string[] = [];
        if (input.title !== undefined && input.title !== current.title) {
          next.title = input.title;
          changed.push("title");
          // Cards of tasks this one resolved show its title, and so does the "Also resolved" list of its resolver.
          for (const resolved of repos.tasks.resolvedBy([id])) fx.task(resolved.id);
          if (current.resolvedByTaskId) fx.detail(current.resolvedByTaskId);
          // An epic's tasks show its title on their cards and in their panels.
          if (current.kind === "epic") for (const child of repos.tasks.childrenOf([id])) fx.task(child.id);
        }
        if (input.description !== undefined && input.description !== current.description) {
          next.description = input.description;
          changed.push("description");
        }
        if (input.planContext !== undefined && input.planContext !== current.planContext) {
          next.planContext = input.planContext;
          changed.push("planContext");
        }
        if (input.autoReview !== undefined && input.autoReview !== current.autoReview) {
          next.autoReview = input.autoReview;
          changed.push("autoReview");
        }
        if (input.reviewModel !== undefined && !sameModelChoice(input.reviewModel, current.reviewModel)) {
          next.reviewModel = overrideValue(input.reviewModel);
          changed.push("reviewModel");
        }
        if (
          input.prReviewers !== undefined &&
          JSON.stringify(input.prReviewers) !== JSON.stringify(current.prReviewers)
        ) {
          if (current.kind === "epic" && input.prReviewers !== null) {
            throw new AppError("VALIDATION", "An epic has no PR of its own to review: set reviewers on its tasks.");
          }
          next.prReviewers = input.prReviewers;
          changed.push("prReviewers");
        }
        if (input.operationModels !== undefined) {
          const models = applyTaskOperationModels(current.operationModels, input.operationModels);
          if (!sameTaskOperationModels(models, current.operationModels)) {
            if (current.kind === "epic" && Object.keys(models).length) {
              throw new AppError("VALIDATION", "Sail runs on an epic's tasks, not the epic: set models on its tasks.");
            }
            next.operationModels = models;
            changed.push("operationModels");
          }
        }
        if (current.kind === "epic" && input.manual) throw new AppError("VALIDATION", EPIC_MANUAL_MESSAGE);
        const manual = input.manual ?? current.manual;
        if (manual && input.sail) throw new AppError("VALIDATION", MANUAL_SAIL_MESSAGE);
        if (manual && input.autoMerge) throw new AppError("VALIDATION", MANUAL_AUTO_MERGE_MESSAGE);
        if (manual && input.mockupFirst) throw new AppError("VALIDATION", MANUAL_MOCKUP_MESSAGE);
        if (manual !== current.manual) {
          // Back to a code task outside Backlog, it would sit there with no plan, which the plan gate forbids.
          if (!manual && current.status !== "backlog" && repos.plans.countSteps(id) === 0) {
            throw new AppError(
              "VALIDATION",
              `${taskLabel(current)} has no plan, so it can only become a code task in Backlog; add a plan first`,
            );
          }
          next.manual = manual;
          changed.push("manual");
          // A round still waiting for a reviewer would wait forever: nothing reviews a manual task.
          const round = manual ? repos.reviews.latest(id) : null;
          if (round && (round.status === "pending" || round.status === "running" || round.status === "stalled")) {
            const error = "The task became a manual task";
            repos.reviews.update({ ...round, status: "failed", error, updatedAt: now, completedAt: now });
            fx.log(id, actor, "review_status", { round: round.round, status: "failed", error });
          }
          // Agents and Sail leave a manual task alone, so its flags for them go.
          if (manual && current.sail !== null) {
            next.sail = null;
            changed.push("sail");
          }
          if (manual && current.autoMerge !== null) {
            next.autoMerge = null;
            changed.push("autoMerge");
          }
          if (manual && current.mockupFirst) {
            next.mockupFirst = false;
            changed.push("mockupFirst");
          }
          if (manual) next.targetBranch = null;
        }
        if (current.kind === "epic" && input.sail != null) throw new AppError("VALIDATION", EPIC_SAIL_MESSAGE);
        if (input.sail !== undefined && !manual && input.sail !== current.sail) {
          next.sail = input.sail;
          changed.push("sail");
        }
        if (current.kind === "epic" && input.priority) throw new AppError("VALIDATION", EPIC_PRIORITY_MESSAGE);
        if (input.priority !== undefined && input.priority !== current.priority) {
          next.priority = input.priority;
          changed.push("priority");
        }
        if (current.kind === "epic" && input.dueDate) throw new AppError("VALIDATION", EPIC_DUE_DATE_MESSAGE);
        if (input.dueDate !== undefined && input.dueDate !== current.dueDate) {
          next.dueDate = input.dueDate;
          changed.push("dueDate");
        }
        if (current.kind === "epic" && input.autoMerge != null) {
          throw new AppError("VALIDATION", EPIC_AUTO_MERGE_MESSAGE);
        }
        if (current.kind === "epic" && input.mockupFirst) throw new AppError("VALIDATION", EPIC_MOCKUP_MESSAGE);
        if (input.autoMerge && input.mockupFirst) throw new AppError("VALIDATION", MOCKUP_OR_MERGE_MESSAGE);
        if (!manual) {
          // One choice stored as two flags (contracts checkWithUser.ts): setting either clears the other.
          const autoMerge =
            input.autoMerge === undefined && input.mockupFirst && current.autoMerge ? null : input.autoMerge;
          if (autoMerge !== undefined && autoMerge !== current.autoMerge) {
            next.autoMerge = autoMerge;
            changed.push("autoMerge");
          }
          const mockupFirst = input.autoMerge ? false : input.mockupFirst;
          if (mockupFirst !== undefined && mockupFirst !== current.mockupFirst) {
            next.mockupFirst = mockupFirst;
            changed.push("mockupFirst");
          }
        }
        const movedProject = input.projectId !== undefined && input.projectId !== current.projectId;
        if (movedProject) {
          const project = deps.projects.get(input.projectId!);
          next.projectId = project.id;
          next.position = endOfLane(next);
          fx.log(id, actor, "moved_project", { from: current.projectId, to: project.id });
          if (!sameRepository(current.projectId, project.id)) {
            // A branch of the old repository, which the new one may have too by chance, as something else.
            next.targetBranch = null;
            // One the board made too: over there a branch of that name would be somebody else's.
            if (current.kind === "epic" && current.delivery === "integration") {
              throw new AppError(
                "VALIDATION",
                `Epic ${taskLabel(current)} is delivered through ${current.integrationBranch}, a branch of its project's ` +
                  "repository. Change its delivery to pull requests to main first, or move its tasks without it.",
              );
            }
          }
        }
        if (input.targetBranch && current.kind === "epic") throw new AppError("VALIDATION", EPIC_TARGET_MESSAGE);
        if (input.targetBranch && manual) throw new AppError("VALIDATION", MANUAL_TARGET_MESSAGE);
        // Compared with what a move to another repository leaves: the same name passed with it is chosen there anew.
        if (input.targetBranch !== undefined && input.targetBranch !== next.targetBranch) {
          if (input.targetBranch) assertTargetBranch(repos, input.targetBranch, next.projectId, id);
          next.targetBranch = input.targetBranch;
        }
        if (input.epicId && current.kind === "epic") {
          throw new AppError("VALIDATION", "Epics don't nest; an epic has no epic");
        }
        // A task and its epic share a project, so a task moved elsewhere leaves its epic unless given one there.
        const parentId =
          input.epicId !== undefined
            ? input.epicId && epicFor(input.epicId, next.projectId).id
            : movedProject
              ? null
              : current.parentId;
        if (parentId !== current.parentId) {
          next.parentId = parentId;
          const from = current.parentId ? record(current.parentId) : null;
          const to = parentId ? record(parentId) : null;
          logEpicChange(next, from, to, actor, fx);
        }
        if (current.kind !== "epic" && !opts.byUser) assertMayRetarget(current, next);
        if (next.targetBranch !== current.targetBranch) {
          fx.log(id, actor, "target_changed", { from: current.targetBranch, to: next.targetBranch });
        }
        if (input.archived !== undefined && input.archived !== (current.archivedAt !== null)) {
          // An archived epic leaves the board, so its open tasks would show loose while still claiming it.
          if (input.archived && current.kind === "epic") {
            const open = repos.tasks.childrenOf([id]).filter((c) => c.archivedAt === null && c.status !== "done");
            if (open.length > 0) {
              throw new AppError(
                "VALIDATION",
                `Epic ${taskLabel(current)} still has open tasks (${open.map((c) => taskLabel(c)).join(", ")}). ` +
                  "Finish, close or archive them, or take them out of the epic, before archiving it.",
              );
            }
          }
          next.archivedAt = input.archived ? now : null;
          // Back in use here, so it no longer stands for a task that moved away.
          if (!input.archived) next.movedTo = null;
          if (!input.archived) next.position = endOfLane(next);
          fx.log(id, actor, input.archived ? "archived" : "unarchived");
        }
        if (opts.byUser || opts.usersWord) {
          if (input.autoMerge) next.signOffs = signedOffBy(current, null, actor, fx);
          // The user looks at the pull request themselves again, so an agent's Never later lets nothing through unseen.
          else if (current.autoMerge && !next.autoMerge && current.signOffs.length) {
            next.signOffs = [];
            fx.log(id, actor, "sign_off_withdrawn", { requests: current.signOffs.map((s) => s.request) });
          }
        }
        repos.tasks.update(withSuggestedModel(next, input.suggestedModel, actor, fx));
        // An epic takes its children along, since they must share its project.
        if (movedProject && current.kind === "epic") {
          for (const child of repos.tasks.childrenOf([id])) {
            const moved = {
              ...child,
              projectId: next.projectId,
              position: endOfLane({ ...child, projectId: next.projectId }),
              ...(sameRepository(current.projectId, next.projectId) ? {} : { targetBranch: null }),
              updatedAt: now,
            };
            if (!opts.byUser) assertMayRetarget(child, moved);
            repos.tasks.update(moved);
            if (child.targetBranch && !moved.targetBranch) {
              fx.log(child.id, actor, "target_changed", { from: child.targetBranch, to: null });
            }
            fx.log(child.id, actor, "moved_project", {
              from: current.projectId,
              to: next.projectId,
              withEpic: current.number,
            });
          }
        }
        const archivedChanged = next.archivedAt !== current.archivedAt;
        if (archivedChanged && current.kind === "epic") {
          if (next.archivedAt !== null) {
            // Open tasks were refused above, so what is left is Done.
            archiveWithEpic(
              next,
              repos.tasks.childrenOf([id]).filter((c) => c.archivedAt === null),
              actor,
              fx,
            );
          } else {
            unarchiveWithEpic(next, current.archivedAt!, actor, fx);
            // It left as Done, but may have come back to tasks moved in or out of it since.
            syncEpic(id, actor, fx);
          }
        }
        // A task joining an archived epic is refused (epicFor), so an archived one here is the epic it was already in.
        if (archivedChanged && next.archivedAt === null && current.kind !== "epic") {
          unarchiveEpicFor(next, false, actor, fx);
        }
        if (current.parentId && (current.parentId !== next.parentId || archivedChanged)) {
          syncEpic(current.parentId, actor, fx);
        }
        if (next.parentId && (next.parentId !== current.parentId || archivedChanged))
          syncEpic(next.parentId, actor, fx);
        if (input.labels !== undefined) deps.labels.setIn(id, input.labels, actor, fx);
        // Removals first, so one call can swap a blocker.
        if (input.removeBlockedBy?.length) deps.relations().removeBlockersIn(id, input.removeBlockedBy, actor, fx);
        if (input.addBlockedBy?.length) deps.relations().addBlockersIn(id, input.addBlockedBy, actor, fx);
        if (changed.length > 0) fx.log(id, actor, "updated", { fields: changed });
        if (changed.includes("title")) linkTitleKeys(id, next.title, actor, current.title);
        fx.task(id);
      });
      // The owner turning Sail on approves what they saw (ADR 0046): on again too, for a task an agent flagged.
      if (input.sail === true) deps.approvals().ownerFlagged(id, "sail", input.approving);
      if (input.autoMerge && (opts.byUser || opts.usersWord)) answered(id);
      return service.detail(id);
    },

    signOff(id, requests, actor) {
      core.write((fx) => {
        const current = record(id);
        const made = askedOn(id).flatMap(({ linkId, requests: asked }) =>
          asked.map((request) => ({ linkId, request })),
        );
        if (!requests.every((wanted) => hasRequest(made, wanted))) {
          throw new AppError(
            "CONFLICT",
            `The reviews of ${taskLabel(current)}'s pull request changed, so nothing was signed off. Look at what they ask now.`,
          );
        }
        const signOffs = signedOffBy(current, requests, actor, fx);
        // Said again (a second tab, a double click): it stays as first recorded.
        if (signOffs.length === current.signOffs.length) return;
        repos.tasks.update({ ...current, signOffs, updatedAt: nowIso() });
        fx.task(id);
      });
      answered(id);
      return service.detail(id);
    },

    setRunOn(id, runOn, actor, opts = {}) {
      core.write((fx) => {
        const current = record(id);
        const label = taskLabel(current);
        // An epic's choice is for its tasks that don't choose themselves; a cloud board's only (ADR 0039).
        const epic = current.kind === "epic";
        // A pull-back (`afterStart`) only records where the task now is, whatever it has become meanwhile.
        if (!opts.afterStart) {
          if (epic && !repos.inCloud) {
            throw new AppError("VALIDATION", `${label} is an epic; its tasks each run somewhere`);
          }
          if (epic && runOn === RUN_HERE) {
            throw new AppError("VALIDATION", `${label} is an epic; choose a machine or Any machine for its tasks`);
          }
          if (current.manual) throw new AppError("VALIDATION", `${label} is a manual task; nothing runs it`);
          if (current.archivedAt) throw new AppError("VALIDATION", `${label} is archived`);
          if (isPickedByBoard(runOn) && !repos.inCloud) {
            throw new AppError("VALIDATION", "Any machine is for a board in the cloud; choose a machine");
          }
        }
        const hold = repos.holds.get(id);
        // Only the user's pick puts a started task on a machine, with its hold (`placing`): saved alone it would do nothing.
        if (goesAtPick({ ...current, hold }) && !opts.placing && !opts.afterStart) {
          throw new AppError(
            "CONFLICT",
            `${label} has started and no machine has it: the user picks one under Run on in the task, and it goes there ` +
              "at once",
          );
        }
        // A task pulled back from its machine stays here (`afterStart`); otherwise a finished task keeps its place.
        if (!epic && (hold || (!opts.afterStart && runOnLocked({ status: current.status, hold })))) {
          const where = hold ? (repos.fleet.get(hold.machineId)?.name ?? "a machine") : "this machine";
          throw new AppError(
            "CONFLICT",
            `${label} ${hold && current.status === "planned" ? "was handed to" : "has started on"} ${where}, and stays there` +
              (hold
                ? `: it comes back by itself once it is finished, or pull it back to change where it runs now`
                : `; move it back to Planned to choose again`),
          );
        }
        if (runOn === current.runOn) return;
        // A project keyed by a folder on a machine runs there only, so Any machine is refused for it too.
        const fixed = runOn === ANY_MACHINE && !!deps.projects.get(current.projectId).onMachine;
        const next =
          (runOn === null || runOn === RUN_HERE || runOn === ANY_MACHINE) && !fixed
            ? runOn
            : deps.projects.machineChoice(current.projectId, runOn, { notSetUp: opts.notSetUp ?? false });
        if (next === current.runOn) return;
        repos.tasks.update({ ...current, runOn: next, updatedAt: nowIso() });
        const list = machineListOf(next);
        fx.log(id, actor, "run_on", {
          machine: list
            ? machineListPhrase(list, repos.fleet.all())
            : next === null || next === RUN_HERE || next === ANY_MACHINE
              ? next
              : repos.fleet.get(next)!.name,
        });
        if (epic) {
          // Its tasks not started yet follow it: their cards say where they go, and the machine is part of what the
          // owner approved (approvals.ts).
          for (const child of repos.tasks.childrenOf([id])) {
            if (child.status === "backlog" || child.status === "planned") fx.task(child.id);
          }
          if (isOwner()) approveEpicMachine(repos, id, current.runOn);
        }
      });
      return service.detail(id);
    },

    setDelivery(id, delivery, branch, actor, opts = {}) {
      core.write((fx) => {
        const current = record(id);
        if (current.kind !== "epic")
          throw new AppError("VALIDATION", `${taskLabel(current)} isn't an epic; only epics have a delivery`);
        if (delivery === "integration" && !branch) {
          throw new AppError("VALIDATION", "Integration delivery needs its branch");
        }
        const nextBranch = delivery === "integration" ? branch : null;
        const adopted = nextBranch !== null && opts.adopted === true;
        const sameBranch = current.integrationBranch === nextBranch && current.integrationBranchAdopted === adopted;
        if (current.delivery === delivery && sameBranch) return;
        const children = assembleSummaries(repos, repos.tasks.childrenOf([id])).values();
        const started = startedEpicTasks([...children].map((c) => c.summary));
        const startedLabels = started.map((c) => taskLabel(c)).join(", ");
        // Work an agent would send elsewhere. Moved back to Planned, archived or closed first makes no difference: it can
        // be brought back afterwards. A manual one counts, as an agent can switch that too.
        const begun = repos.tasks.childrenOf([id]).filter((c) => c.targetBranch === null && isStarted(c));
        if (current.delivery === "integration" && nextBranch !== current.integrationBranch && started.length > 0) {
          const where = delivery === "main" ? "go back to pull requests to main" : `move to ${nextBranch}`;
          throw new AppError(
            "VALIDATION",
            `Epic ${taskLabel(current)} can't ${where}: ${startedLabels} already started from ` +
              `${current.integrationBranch}, and their branches and pull requests target it. Finish the epic through its ` +
              "integration branch.",
          );
        }
        if (!opts.byUser && begun.length > 0 && !sameBranch) {
          throw new AppError(
            "VALIDATION",
            `${begun.map((c) => taskLabel(c)).join(", ")} already started, so only the user can deliver epic ` +
              `${taskLabel(current)} through ${nextBranch ?? "pull requests to main"}, on the board`,
          );
        }
        // In this repository: the epic, or its project's address, may have been another's then.
        const repository = repos.projects.get(current.projectId)?.repository ?? null;
        const made = () =>
          repos.logbook
            .ofTypes([id], ["delivery_changed"])
            .some(
              (e) =>
                e.payload.branch === nextBranch && e.payload.adopted !== true && e.payload.repository === repository,
            );
        if (nextBranch !== null && !adopted && opts.found && !made()) {
          throw new AppError(
            "VALIDATION",
            `The repository already has a branch ${nextBranch}, the name of epic ${taskLabel(current)}'s own, and the ` +
              "board didn't make it. To deliver the epic through it as it is, name it as an existing branch; otherwise " +
              "rename or delete it, or change the epic's title",
          );
        }
        if (adopted) {
          assertTargetName(nextBranch);
          const task = taskOnBranch(repos, nextBranch, current.projectId);
          if (task) {
            throw new AppError(
              "VALIDATION",
              `${nextBranch} is the branch ${taskLabel(task)}'s own work is on, and that task is still open`,
            );
          }
          const epic = projectsOfRepository(repos, current.projectId)
            .flatMap((projectId) => repos.tasks.list({ projectId }))
            .find(
              (t) =>
                t.id !== id &&
                t.status !== "done" &&
                t.delivery === "integration" &&
                t.integrationBranch === nextBranch,
            );
          if (epic) throw new AppError("VALIDATION", `${nextBranch} is epic ${taskLabel(epic)}'s branch`);
        }
        // A merge marked by hand was for the branch it was marked on.
        repos.tasks.update({
          ...current,
          delivery,
          integrationBranch: nextBranch,
          integrationBranchAdopted: adopted,
          integrationMergedAt: null,
          updatedAt: nowIso(),
        });
        fx.log(id, actor, "delivery_changed", {
          delivery,
          branch: nextBranch,
          ...(nextBranch === null ? {} : { repository }),
          ...(adopted ? { adopted } : {}),
        });
        // Integration holds a finished epic in Review until its branch merges; main lets it finish on its tasks.
        syncEpic(id, actor, fx);
        // Its tasks' summaries carry the branch they start from.
        for (const child of repos.tasks.childrenOf([id])) fx.task(child.id);
      });
      return service.detail(id);
    },

    move(id, input, actor, because) {
      // Only a move into Planned approves (ADR 0046): reordering a card already there doesn't.
      let intoPlanned = false;
      core.write((fx) => {
        const current = record(id);
        const status = input.status ?? current.status;
        const statusChanged = status !== current.status;
        intoPlanned = statusChanged && status === "planned";
        if (statusChanged && current.kind === "epic" && current.resolution !== null) {
          if (current.archivedAt !== null) {
            throw new AppError("VALIDATION", `Epic ${taskLabel(current)} is archived; unarchive it first`);
          }
          // Moving a closed epic out of Done reopens it: its status then follows its tasks again, wherever it was
          // asked to go.
          syncEpicStatus(repos, id, actor, fx, { reopen: true });
          return;
        }
        if (statusChanged && current.kind === "epic") {
          // The one move an epic takes: an integration epic whose tasks are all done is marked merged into the default
          // branch, for when there is no PR to watch for it. Its status then follows from that (syncEpic).
          if (status === "done" && current.delivery === "integration") {
            const children = repos.tasks.childrenOf([id]).filter((c) => c.archivedAt === null);
            const open = children.filter((c) => c.status !== "done");
            if (open.length > 0 || children.length === 0) {
              throw new AppError(
                "VALIDATION",
                `${taskLabel(current)} can be marked merged into the default branch once all its tasks are done` +
                  (open.length > 0 ? `; still open: ${open.map((c) => taskLabel(c)).join(", ")}` : "; it has none yet"),
              );
            }
            repos.tasks.update({ ...current, integrationMergedAt: nowIso(), updatedAt: nowIso() });
            fx.log(id, actor, "integration_marked_merged", { branch: current.integrationBranch });
            syncEpic(id, actor, fx);
            return;
          }
          throw new AppError(
            "VALIDATION",
            `${taskLabel(current)} is an epic; its status follows its child tasks, so move those instead, or close ` +
              "it to finish it as it stands" +
              (current.delivery === "integration"
                ? ". Once they are all done, move it to Done to mark its branch merged into the default branch"
                : ""),
          );
        }
        if (statusChanged && status !== "backlog" && !current.manual && repos.plans.countSteps(id) === 0) {
          throw planRequired(taskNumberValue(current));
        }
        const trusted = deps.approvals().trustedCaller();
        // A yes of the user's that was passed on is the go for this task (ADR 0056).
        const saidYes = yesPassedOn(current.approval) && !current.approval?.drifted;
        if (intoPlanned && trusted !== null && !saidYes) {
          throw new AppError(
            "VALIDATION",
            `Tasks from ${trusted} go to Backlog, and the user moves them to Planned. Leave ${taskLabel(current)} where it is, unless their yes to it is recorded with approve_task first.`,
          );
        }
        // A Trusted machine's approval leaves the go to the user: nobody else sends its task towards Sail.
        const approval = current.approval;
        if (intoPlanned && awaitsGo(approval) && !actsAsOwner()) {
          throw new AppError(
            "VALIDATION",
            `${taskLabel(current)} came from ${approval?.by?.name ?? "a machine"}, whose tasks go to Backlog: the user ` +
              "moves it to Planned themselves, on the board, or says yes to it and that is recorded with approve_task, " +
              "where you have that tool: you can move it after that. Until then leave it where it is; if they asked you " +
              "to move it and you have no such tool, tell them to drag it to Planned on the board.",
          );
        }
        if (!statusChanged && !input.beforeId && !input.afterId) return;
        if (input.beforeId === id || input.afterId === id) {
          throw new AppError("VALIDATION", "A task cannot be placed relative to itself");
        }
        const lane = repos.tasks.lane(current.projectId, status).filter((t) => t.id !== id);
        const now = nowIso();
        // Reopening a closed task drops its resolution, so it reads as open work again.
        const reopened = statusChanged && current.resolution !== null;
        // Out of Done it is open work, which an archived task would hide.
        const leavesDone = statusChanged && current.status === "done";
        const unarchived = leavesDone && current.archivedAt !== null;
        repos.tasks.update({
          ...current,
          status,
          position: positionAmong(lane, input),
          updatedAt: now,
          statusChangedAt: statusChanged ? statusChangeTime(repos, id, now) : current.statusChangedAt,
          ...(reopened ? { resolution: null, resolvedByTaskId: null } : {}),
          ...(unarchived ? { archivedAt: null, movedTo: null } : {}),
          ...(status === "done" ? { attentionRequest: null } : {}),
        });
        if (status === "done" && current.attentionRequest) fx.log(id, actor, "attention_cleared", { finished: true });
        if (reopened && current.resolvedByTaskId) fx.detail(current.resolvedByTaskId);
        if (statusChanged) {
          fx.log(id, actor, "status_changed", {
            ...because,
            from: current.status,
            to: status,
            ...(reopened ? { clearedResolution: current.resolution } : {}),
          });
          if (unarchived) fx.log(id, actor, "unarchived", { reopened: true });
          // A merge seen before the task reached Review was used up then; finish it now. Coming back from Done
          // is a deliberate reopen, so it stays put. The follow-up is its own move, logged as "github".
          if (status === "review" && current.status !== "done") deps.links().completeIfPrsDone(id);
          // Still in Review (not completed by a merged PR just now): with auto-review on, a reviewer is due.
          if (status === "review" && record(id).status === "review" && deps.reviews().effectiveAutoReview(id)) {
            deps.reviews().openRoundIn(id, { trigger: "move", actor }, fx);
          }
          // Leaving Done inside an archived epic is a reopen: the epic comes back with it.
          if (leavesDone) unarchiveEpicFor(current, true, actor, fx);
          if (current.parentId) syncEpic(current.parentId, actor, fx);
        } else fx.task(id);
      });
      // The owner moving a task to Planned approves what they saw (ADR 0046).
      if (intoPlanned) deps.approvals().ownerFlagged(id, "planned", input.approving);
      return service.summary(id);
    },

    close(id, input: CloseInput, actor, because) {
      core.write((fx) => {
        let current = record(id);
        // Where it was before its tasks closed with it, which re-derives an epic.
        const from = current.status;
        const by = closingTask(current, input);
        let abandoned: { abandonedBranch: string } | Record<string, never> = {};
        if (current.kind === "epic") {
          if (by?.parentId === current.id) {
            throw new AppError(
              "VALIDATION",
              `${taskLabel(by)} is one of ${taskLabel(current)}'s own tasks; an epic can't be closed against it`,
            );
          }
          // Its open work goes with it, as won't do whatever the epic's own resolution: through the service, so a
          // task a machine holds is closed there too. Done tasks keep the resolution they finished with.
          const open = repos.tasks.childrenOf([id]).filter((c) => c.archivedAt === null && c.status !== "done");
          for (const task of open) {
            service.close(task.id, { resolution: "wont_do" }, actor, { withEpic: taskNumberValue(current) });
          }
          const merge = epicMergeOf(repos, current, repos.links.forTasks([id]).map(toLink));
          if (merge && !merge.merged && current.integrationBranch) {
            abandoned = { abandonedBranch: current.integrationBranch };
          }
          current = record(id);
        }
        const now = nowIso();
        const statusChanged = current.status !== "done";
        repos.tasks.update({
          ...current,
          status: "done",
          position: statusChanged ? endOfLane({ ...current, status: "done" }) : current.position,
          updatedAt: now,
          statusChangedAt: statusChanged ? statusChangeTime(repos, id, now) : current.statusChangedAt,
          resolution: input.resolution,
          resolvedByTaskId: by?.id ?? null,
          // A finished task no longer asks; keeping it would bring it back if the task is reopened.
          attentionRequest: null,
        });
        fx.log(id, actor, "closed", {
          ...because,
          resolution: input.resolution,
          from,
          ...(by ? { byTask: taskNumberValue(by) } : {}),
          ...abandoned,
        });
        if (current.kind === "epic") fx.task(id);
        if (by) fx.detail(by.id);
        if (current.resolvedByTaskId && current.resolvedByTaskId !== by?.id) fx.detail(current.resolvedByTaskId);
        // Closed with its epic: the epic's own close sets its status next, so re-deriving it here would only log a
        // move the close then overrides.
        if (current.parentId && because?.withEpic === undefined) syncEpic(current.parentId, actor, fx);
      });
      return service.detail(id);
    },

    archiveFinishedEpic(id, actor) {
      return core.write((fx) => {
        const epic = record(id);
        if (epic.kind !== "epic") throw new AppError("VALIDATION", `${taskLabel(epic)} is not an epic`);
        if (epic.archivedAt !== null) throw new AppError("VALIDATION", `Epic ${taskLabel(epic)} is already archived`);
        const tasks = repos.tasks.childrenOf([id]).filter((c) => c.archivedAt === null);
        const open = tasks.filter((c) => c.status !== "done");
        if (open.length > 0) {
          throw new AppError(
            "VALIDATION",
            `Epic ${taskLabel(epic)} still has open tasks (${open.map((c) => taskLabel(c)).join(", ")})`,
          );
        }
        if (epic.status !== "done")
          throw new AppError("VALIDATION", `Epic ${taskLabel(epic)} isn't finished (not in Done)`);
        const now = nowIso();
        const archived = { ...epic, archivedAt: now, updatedAt: now };
        archiveWithEpic(archived, tasks, actor, fx);
        repos.tasks.update(archived);
        fx.log(id, actor, "archived", { tasks: tasks.length });
        fx.task(id);
        return tasks.length;
      });
    },

    addNote(id, text, actor) {
      const body = text.trim();
      if (!body) throw new AppError("VALIDATION", "Note text must not be empty");
      return core.write((fx) => {
        const task = record(id);
        const now = nowIso();
        repos.tasks.update({ ...task, updatedAt: now });
        fx.task(id);
        if (endQuietNotice(repos, id, actor, now)) fx.notificationsChanged();
        return repos.logbook.append(id, now, actor, "note", { text: body });
      });
    },

    delete(refs, opts, actor) {
      return core.write((fx) => {
        // One stamp per delete, later than any already in the trash: two deletes never share one, so an epic's
        // restore can't pick up a task of it deleted on its own in the same millisecond.
        const latest = repos.tasks.latestDeletedAt();
        const now = nowIso();
        const at = latest && latest >= now ? new Date(Date.parse(latest) + 1).toISOString() : now;
        // Epics last: an epic's task picked with it is then in the trash with the epic's stamp and parent, so restoring
        // the epic brings it back too, whichever order the picks came in.
        const tasks = [...new Map(refs.map((ref) => [service.resolveId(ref), null])).keys()]
          .map(record)
          .sort((a, b) => Number(a.kind === "epic") - Number(b.kind === "epic"));
        const deleted: string[] = [];
        for (const task of tasks) {
          // Already gone with an epic earlier in this call.
          if (deleted.includes(task.id)) continue;
          deleted.push(...trashIn(record(task.id), opts.withTasks ?? false, at, actor, fx));
        }
        return deleted;
      });
    },

    restore(refs, actor) {
      return core.write((fx) => {
        // A task already back (an epic restored it, or it came back from Settings before Undo) is skipped, so one
        // stale id doesn't cost the rest. Epics first, so a task doesn't come back loose while its epic is still in the
        // trash a step behind it.
        const tasks = refs
          .map(anyRecord)
          .filter((t) => t.deletedAt !== null)
          .sort((a, b) => Number(b.kind === "epic") - Number(a.kind === "epic"));
        const restored: string[] = [];
        for (const task of tasks) {
          const current = repos.tasks.getAny(task.id);
          if (!current?.deletedAt) continue;
          restored.push(...restoreIn(current, actor, fx));
        }
        return restored;
      });
    },

    trash() {
      const days = retentionDays();
      const tasks = repos.tasks.trashed();
      const numbers = new Map(tasks.map((t) => [t.id, t]));
      return tasks.map((t) => {
        const epic = t.parentId ? numbers.get(t.parentId) : undefined;
        return {
          id: t.id,
          number: t.number,
          numberPrefix: t.numberPrefix,
          title: t.title,
          kind: t.kind,
          projectId: t.projectId,
          status: t.status,
          deletedAt: t.deletedAt!,
          purgeAt: new Date(Date.parse(t.deletedAt!) + days * DAY_MS).toISOString(),
          withEpic: epic && epic.deletedAt === t.deletedAt ? epic.number : null,
        };
      });
    },

    purge(refs, actor) {
      const removed = core.write((fx) => {
        const ids: string[] = [];
        // All of them first: an epic takes the tasks deleted with it along, which may be named here too.
        for (const task of refs.map(trashedRecord)) {
          if (!ids.includes(task.id)) ids.push(...purgeIn(task, actor, fx));
        }
        return ids;
      });
      // After the commit: a purge that rolled back keeps its images.
      for (const id of removed) deps.attachments.removeFilesOf(id);
    },

    purgeExpired() {
      const cutoff = new Date(core.now().getTime() - retentionDays() * DAY_MS).toISOString();
      const expired = repos.tasks.deletedBefore(cutoff);
      if (expired.length === 0) return 0;
      const removed = core.write((fx) => {
        const ids: string[] = [];
        for (const task of expired) {
          if (!ids.includes(task.id) && repos.tasks.getAny(task.id)) ids.push(...purgeIn(task, PURGE_ACTOR, fx));
        }
        return ids;
      });
      for (const id of removed) deps.attachments.removeFilesOf(id);
      return removed.length;
    },
  };

  return { service, record };
}
