import type { QueryKey } from "@tanstack/react-query";
import {
  applyTaskOperationModels,
  applyWhereWrites,
  isBlocked,
  overrideValue,
  type BoardSnapshot,
  type MoveTaskInput,
  type NotificationList,
  type Project,
  type SailConfig,
  type SailMode,
  type SailModeRow,
  type SailScopeEntry,
  type TaskDetail,
  type TaskRef,
  type TaskRelation,
  type TaskSummary,
  type UpdateProjectInput,
  type UpdateTaskInput,
  type WhereTarget,
} from "@repo/contracts";
import { applyMove } from "./boardReducer";
import { changeItem, shownIn, withValues, type Shown } from "./optimistic";
import { queryKeys } from "./queryKeys";

/*
 * What a change to a task or a project looks like before the server has it (optimistic.ts). Only what the change itself
 * says: what the server works out from it (an epic's column, what needs attention) comes with its answer.
 */

/** Changes a task wherever it shows, in a summary as in a detail. */
type TaskChange = <T extends TaskSummary>(task: T) => T;
type FindTask = (id: string) => TaskSummary | undefined;

/** Shows a change to each task named: on its card, in its panel and in its epic's. */
export function shownInTasks(changes: ReadonlyMap<string, TaskChange>, find: FindTask): Shown[] {
  const each = <T extends TaskSummary>(tasks: T[]): T[] => tasks.map((task) => changes.get(task.id)?.(task) ?? task);
  const epics = [...changes.keys()].flatMap((id) => find(id)?.parent?.id ?? []);
  return [
    // An archived task leaves the board, as its event has it.
    shownIn<BoardSnapshot>(queryKeys.board, (board) => ({
      ...board,
      tasks: each(board.tasks).filter((task) => task.archivedAt === null),
    })),
    shownIn<TaskSummary[]>(queryKeys.archivedTasks, (tasks) => each(tasks).filter((task) => task.archivedAt !== null)),
    ...[...new Set([...changes.keys(), ...epics])].map((id) =>
      shownIn<TaskDetail>(queryKeys.task(id), (detail) => {
        const [task] = each([detail]);
        return { ...task!, children: each(detail.children) };
      }),
    ),
  ];
}

const refOf = ({ id, number, numberPrefix, title }: TaskSummary): TaskRef => ({
  id,
  number,
  ...(numberPrefix === undefined ? {} : { numberPrefix }),
  title,
});

const relationTo = (task: TaskSummary): TaskRelation => ({
  ...refOf(task),
  status: task.status,
  archived: task.archivedAt !== null,
});

/** By number, as the server lists them. */
const related = (relations: TaskRelation[], add: TaskSummary[], remove: readonly string[]): TaskRelation[] => {
  const kept = relations.filter((r) => !remove.includes(r.id));
  const added = add.filter((task) => !kept.some((r) => r.id === task.id)).map(relationTo);
  return added.length > 0 ? [...kept, ...added].sort((a, b) => a.number - b.number) : kept;
};

/**
 * What an edit changes, for each task it changes. `find` gives a task on the board; `now` is when it was made. A target
 * branch isn't here: it is looked for on GitHub first, and refused when it isn't there.
 */
export function taskEdit(
  { id, ...input }: UpdateTaskInput & { id: string },
  find: FindTask,
  now: string,
): ReadonlyMap<string, TaskChange> {
  const epic = find(id)?.kind === "epic";
  const tasksOf = (ids: readonly string[] = []) => ids.flatMap((other) => find(other) ?? []);
  const blockers = tasksOf(input.addBlockedBy);
  const freed = input.removeBlockedBy ?? [];
  // The server refuses to move or archive an epic whose tasks are in the way, and takes them along otherwise.
  const projectId = epic ? undefined : input.projectId;
  const archived = epic ? undefined : input.archived;
  const parent = input.epicId ? find(input.epicId) : null;
  const edit: TaskChange = (task) => {
    const blockedBy = related(task.blockedBy, blockers, freed);
    const manual = input.manual ?? task.manual;
    const next = withValues<TaskSummary>(task, {
      title: input.title,
      labels: input.labels && [...input.labels].sort(byName),
      autoReview: input.autoReview,
      reviewModel: input.reviewModel === undefined ? undefined : overrideValue(input.reviewModel),
      prReviewers: input.prReviewers,
      operationModels:
        input.operationModels === undefined
          ? undefined
          : applyTaskOperationModels(task.operationModels ?? {}, input.operationModels),
      // A task for a person is left alone by Sail, so its flags go.
      sail: manual ? null : input.sail,
      autoMerge: manual ? null : input.autoMerge,
      mockupFirst: manual ? false : input.mockupFirst,
      priority: input.priority,
      manual: input.manual,
      dueDate: input.dueDate,
      suggestedModel: input.suggestedModel
        ? { tier: input.suggestedModel.tier, reason: input.suggestedModel.reason || null }
        : input.suggestedModel,
      projectId,
      archivedAt: archived === undefined ? undefined : archived ? (task.archivedAt ?? now) : null,
      // A task leaves its epic as it leaves the project.
      parent:
        input.epicId === undefined
          ? projectId === undefined || projectId === task.projectId
            ? undefined
            : null
          : parent && refOf(parent),
    });
    return {
      ...task,
      ...next,
      blockedBy,
      blocked: isBlocked(blockedBy),
      ...("description" in task
        ? withValues<{ description?: string | null; planContext?: string | null }>(
            {},
            { description: input.description, planContext: input.planContext },
          )
        : {}),
    };
  };
  const self = find(id);
  const other = (add: TaskSummary[], remove: readonly string[]): TaskChange => {
    return (task) => ({ ...task, blocks: related(task.blocks, add, remove) });
  };
  return new Map<string, TaskChange>([
    [id, edit],
    ...freed.map((blocker) => [blocker, other([], [id])] as const),
    ...blockers.map((blocker) => [blocker.id, other(self ? [self] : [], [])] as const),
  ]);
}

/** Takes flags off a task by their key, or all of them, and keeps them as dismissed. */
export function dismissedFlags(key: string | undefined, by: string, at: string): TaskChange {
  return (task) => {
    const gone = task.attention.filter((flag) => key === undefined || flag.key === key);
    if (gone.length === 0) return task;
    return {
      ...task,
      attention: task.attention.filter((flag) => !gone.includes(flag)),
      dismissedAttention: [
        ...task.dismissedAttention,
        ...gone.map((flag) => ({ ...flag, dismissedBy: by, dismissedAt: at })),
      ],
    };
  };
}

/** Puts dismissed flags back, by their key or all of them. */
export function restoredFlags(key: string | undefined): TaskChange {
  return (task) => {
    const back = task.dismissedAttention.filter((flag) => key === undefined || flag.key === key);
    if (back.length === 0) return task;
    return {
      ...task,
      attention: [...task.attention, ...back.map(({ dismissedAt: _at, dismissedBy: _by, ...flag }) => flag)],
      dismissedAttention: task.dismissedAttention.filter((flag) => !back.includes(flag)),
    };
  };
}

/**
 * Shows a project's own settings. Its repository, its folder, its target branch and archiving it aren't here: the server
 * can refuse them, so what they do shows once it is known.
 */
export function shownProjectEdit({ id, ...input }: UpdateProjectInput & { id: string }): Shown[] {
  const edit = (project: Project): Project =>
    withValues(project, {
      title: input.title,
      icon: input.icon,
      collapsed: input.collapsed,
      reviewSkill: input.reviewSkill,
      reviewModel: input.reviewModel === undefined ? undefined : overrideValue(input.reviewModel),
      planSkill: input.planSkill,
      runOn: input.runOn,
    });
  return [
    shownIn<BoardSnapshot>(queryKeys.board, (board) => ({
      ...board,
      projects: changeItem(board.projects, id, edit),
    })),
  ];
}

/** Whether an automation's switch at a scope is set to this already. */
export function sameSwitch(
  rows: readonly SailModeRow[],
  automation: string,
  target: WhereTarget,
  mode: SailMode,
): boolean {
  const id = target.kind === "board" ? null : target.id;
  const row = rows.find((r) => r.automation === automation && r.scopeKind === target.kind && r.scopeId === id);
  return (row?.mode ?? "inherit") === mode;
}

/** What a scope resolves to for an automation, which the scopes below it follow. */
type Resolved = Pick<SailScopeEntry, "enabled" | "preview" | "source" | "effectiveConfig">;

/**
 * An automation's switch and config at a scope with a change in it. `above` is what it resolves to without a switch or
 * a setting of its own there.
 */
export function scopeEntryEdit(
  entry: SailScopeEntry,
  kind: WhereTarget["kind"],
  { mode, config }: Pick<ScopeEdit, "mode" | "config">,
  above: Resolved,
): SailScopeEntry {
  const own = config ? config(entry.config, above.effectiveConfig) : entry.config;
  const effectiveConfig = { ...entry.effectiveConfig, ...own };
  for (const key of Object.keys(entry.config)) {
    if (key in own) continue;
    if (key in above.effectiveConfig) effectiveConfig[key] = above.effectiveConfig[key];
    else delete effectiveConfig[key];
  }
  const next = { ...entry, config: own, effectiveConfig };
  if (mode === undefined) return next;
  if (mode === "inherit") {
    return { ...next, mode, enabled: above.enabled, preview: above.preview, source: above.source };
  }
  if (mode === "off") return { ...next, mode, enabled: false, preview: false, source: kind };
  return { ...next, mode, lastOnMode: mode, enabled: true, preview: mode !== "on", source: kind };
}

/** The config set at a scope after an edit of it. `above` is what applies there for a key that isn't set. */
export type ScopeConfigEdit = (current: SailConfig, above: SailConfig) => SailConfig;

/** A change to an automation at one scope. */
export interface ScopeEdit {
  target: WhereTarget;
  mode?: SailMode | undefined;
  config?: ScopeConfigEdit | undefined;
}

/** From the widest scope to the narrowest: one with a switch of its own doesn't follow those before it. */
const SCOPE_ORDER: readonly SailScopeEntry["source"][] = ["default", "board", "project", "epic"];

/** The entry of a scope below the one that changed from `before` to `after`. */
function followed(
  entry: SailScopeEntry,
  before: SailScopeEntry,
  after: SailScopeEntry,
  kind: WhereTarget["kind"],
  /** The config set at a scope between the two. */
  between: SailConfig,
): SailScopeEntry {
  const effectiveConfig = { ...entry.effectiveConfig };
  for (const key of new Set([...Object.keys(before.config), ...Object.keys(after.config)])) {
    if (key in entry.config || key in between) continue;
    if (key in after.effectiveConfig) effectiveConfig[key] = after.effectiveConfig[key];
    else delete effectiveConfig[key];
  }
  const follows = SCOPE_ORDER.indexOf(entry.source) <= SCOPE_ORDER.indexOf(kind);
  const { enabled, preview, source } = follows ? after : entry;
  return { ...entry, enabled, preview, source, effectiveConfig };
}

export const scopeKeyOf = (target: WhereTarget): QueryKey =>
  target.kind === "board"
    ? queryKeys.sailScope(null)
    : target.kind === "project"
      ? queryKeys.sailScope(target.id)
      : queryKeys.sailEpicScope(target.projectId, target.id);

/**
 * Shows changes to an automation's scopes, made one after another: at each scope, in every one below it that follows it
 * (a project the board is switched off for would show as on by itself), and in the list of switches. `loaded` are the
 * scopes in the cache and `read` gets one's entries.
 */
export function shownScopeEdits(
  automation: string,
  edits: readonly ScopeEdit[],
  loaded: readonly WhereTarget[],
  read: (target: WhereTarget) => SailScopeEntry[] | undefined,
  defaults: SailConfig,
): Shown[] {
  const shows: Shown[] = [];
  // Each edit starts from what the ones before it made of the entries.
  const now = new Map<string, SailScopeEntry | undefined>();
  const id = (target: WhereTarget) => JSON.stringify(scopeKeyOf(target));
  const entryAt = (target: WhereTarget) =>
    now.has(id(target)) ? now.get(id(target)) : read(target)?.find((e) => e.automation === automation);
  const show = (target: WhereTarget, change: (entry: SailScopeEntry) => SailScopeEntry) => {
    const entry = entryAt(target);
    now.set(id(target), entry && change(entry));
    shows.push(
      shownIn<SailScopeEntry[]>(scopeKeyOf(target), (entries) =>
        entries.map((e) => (e.automation === automation ? change(e) : e)),
      ),
    );
  };
  for (const { target, mode, config } of edits) {
    if (mode !== undefined) {
      shows.push(
        shownIn<SailModeRow[]>(queryKeys.sailModes, (rows) =>
          // One that is there already keeps its place, so that an answer that has it reads as one.
          sameSwitch(rows, automation, target, mode) ? rows : applyWhereWrites(rows, automation, [{ target, mode }]),
        ),
      );
    }
    const before = entryAt(target);
    if (!before) continue;
    const above: Resolved | undefined =
      target.kind === "board"
        ? { enabled: false, preview: false, source: "default", effectiveConfig: defaults }
        : ((target.kind === "epic" ? entryAt({ kind: "project", id: target.projectId }) : undefined) ??
          entryAt({ kind: "board" }));
    // With nothing above loaded, what it goes back to is the server's to say.
    const change = (entry: SailScopeEntry) => scopeEntryEdit(entry, target.kind, { mode, config }, above ?? entry);
    const after = change(before);
    show(target, change);
    for (const below of loaded) {
      if (below.kind === "board" || target.kind === "epic" || below.kind === target.kind) continue;
      if (target.kind === "project" && !(below.kind === "epic" && below.projectId === target.id)) continue;
      const between =
        target.kind === "board" && below.kind === "epic"
          ? (entryAt({ kind: "project", id: below.projectId })?.config ?? {})
          : {};
      show(below, (entry) => followed(entry, before, after, target.kind, between));
    }
  }
  return shows;
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A label to put on a task, or to take off. */
export type LabelEdit = { add: string } | { remove: string };

/** The labels after an edit, sorted as the server keeps them. */
export const withLabel = (labels: readonly string[], edit: LabelEdit): string[] =>
  "remove" in edit
    ? labels.filter((label) => label !== edit.remove)
    : labels.includes(edit.add)
      ? [...labels]
      : [...labels, edit.add].sort(byName);

/** What a move sets on its task. */
export type Placement = Partial<
  Pick<TaskSummary, "status" | "position" | "updatedAt" | "statusChangedAt" | "resolution" | "resolvedBy">
>;

export const placementIn = ({
  status,
  position,
  updatedAt,
  statusChangedAt,
  resolution,
  resolvedBy,
}: TaskSummary): Placement => ({ status, position, updatedAt, statusChangedAt, resolution, resolvedBy });

/** Where a move will put a task, which may be an archived one, next to the cards the board shows now. */
export function movePlacement(
  board: BoardSnapshot | undefined,
  task: TaskSummary | undefined,
  move: MoveTaskInput & { id: string },
  now: string,
): Placement {
  if (!board || !task) return move.status ? { status: move.status } : {};
  const others = board.tasks.filter(({ id }) => id !== task.id);
  const moved = applyMove({ ...board, tasks: [...others, task] }, move, now).tasks.at(-1)!;
  return placementIn(moved);
}

/** The inbox with these read, those that aren't yet. */
export function withRead(list: NotificationList, ids: ReadonlySet<string>, readAt: string): NotificationList {
  const read = list.items.filter((n) => n.readAt === null && ids.has(n.id));
  if (read.length === 0) return list;
  return {
    items: list.items.map((n) => (read.includes(n) ? { ...n, readAt } : n)),
    unread: Math.max(0, list.unread - read.length),
  };
}

/**
 * The inbox with all of it read that was there at the click. It holds the newest only and `unread` counts the rest too,
 * so what is unread afterwards is what came since: newer than anything it showed.
 */
export function withAllRead(list: NotificationList, atClick: NotificationList, readAt: string): NotificationList {
  const before = new Set(atClick.items.map((n) => n.id));
  const newest = atClick.items[0]?.createdAt ?? "";
  const items = list.items.map((n) =>
    n.readAt === null && (before.has(n.id) || n.createdAt < newest) ? { ...n, readAt } : n,
  );
  return { items, unread: items.filter((n) => n.readAt === null).length };
}
