import {
  TASK_STATUSES,
  cardSays,
  searchWords,
  sessionReasonKey,
  type AttentionReason,
  type BoardSnapshot,
  type Project,
  type TaskStatus,
  type TaskSummary,
} from "@repo/contracts";
import {
  hasPr,
  hasTaskOnlyFilters,
  hasTaskOwnFilters,
  isLeftOut,
  matchesTaskOwnFilters,
  type TaskOwnFilters,
} from "./boardFilters.logic";
import { columnComparator, columnSortFor, priorityLaneComparator, type ColumnSorts } from "./columnSort.logic";

export const STATUS_ORDER: ReadonlyArray<TaskStatus> = TASK_STATUSES.map((s) => s.value);
/** A collapsed column shows only the first few cards of each lane until it is expanded. */
export const COLUMN_PREVIEW_COUNT = 5;

export type LaneCells = Readonly<Record<TaskStatus, ReadonlyArray<TaskSummary>>>;

/**
 * An epic's row in its project lane. It spans only the columns its children are in (`start` to `end`,
 * indexes into STATUS_ORDER); an epic with no children shows in Backlog. Its id is the epic's id.
 */
export interface EpicBand {
  id: string;
  epic: TaskSummary;
  cells: LaneCells;
  start: number;
  end: number;
}

/**
 * The priority lane's row id. It is a lane above every project that holds the priority tasks of all of them, so
 * it can't be a project's id; the cards in it keep their own project and can only change column there.
 */
export const PRIORITY_ROW_ID = "priority";

/** Stands in for the priority lane's project, so lanes keep one shape. Only its id and title are used. */
export const PRIORITY_PROJECT: Project = {
  id: PRIORITY_ROW_ID,
  title: "Priority",
  workspaceRoot: null,
  workspaceKey: null,
  repository: null,
  icon: null,
  t3ProjectId: null,
  reviewSkill: null,
  reviewModel: null,
  planSkill: null,
  position: "",
  collapsed: false,
  archivedAt: null,
  createdAt: "",
  updatedAt: "",
};

export interface Lane {
  /** True for the priority lane: `project` is PRIORITY_PROJECT, `cells` span every project and there are no bands. */
  priority?: true;
  project: Project;
  /** Epic bands (epics not yet Done), stacked above the loose cards in the epics' Backlog order. */
  bands: ReadonlyArray<EpicBand>;
  /** Cards in no epic, or whose epic isn't shown. A finished epic is one of them, in Done. */
  cells: LaneCells;
  /** The tasks of each finished epic card in `cells.done`, by epic id: shown inside the card, not loose. */
  epicChildren: Readonly<Record<string, ReadonlyArray<TaskSummary>>>;
}

/**
 * Cards move by dragging only within their row: the project's loose cards (row id = project id) or one
 * epic band (row id = epic id). Joining or leaving an epic happens in the panel.
 */
export interface Row {
  id: string;
  projectId: string;
  cells: LaneCells;
}

export function laneRows(lane: Pick<Lane, "project" | "bands" | "cells">): Row[] {
  return [
    ...lane.bands.map((band) => ({ id: band.id, projectId: lane.project.id, cells: band.cells })),
    { id: lane.project.id, projectId: lane.project.id, cells: lane.cells },
  ];
}

/** The row each shown card is in, by task id. */
export function rowIndex(lanes: ReadonlyArray<Lane>): Map<string, string> {
  const index = new Map<string, string>();
  for (const lane of lanes)
    for (const row of laneRows(lane))
      for (const status of STATUS_ORDER) for (const task of row.cells[status]) index.set(task.id, row.id);
  return index;
}

export function findRow(lanes: ReadonlyArray<Lane>, rowId: string): Row | null {
  for (const lane of lanes) for (const row of laneRows(lane)) if (row.id === rowId) return row;
  return null;
}

/** The lanes with one row's cells replaced; every other lane and band keeps its object. */
export function replaceRowCells(lanes: ReadonlyArray<Lane>, rowId: string, cells: LaneCells): ReadonlyArray<Lane> {
  return lanes.map((lane) => {
    if (lane.project.id === rowId) return { ...lane, cells };
    if (!lane.bands.some((band) => band.id === rowId)) return lane;
    return { ...lane, bands: lane.bands.map((band) => (band.id === rowId ? { ...band, cells } : band)) };
  });
}

/** The columns a band covers: from its first child's column to its last, or Backlog when it has none. */
export function bandSpan(cells: LaneCells): { start: number; end: number } {
  const filled = STATUS_ORDER.flatMap((status, index) => (cells[status].length > 0 ? [index] : []));
  return filled.length ? { start: filled[0]!, end: filled.at(-1)! } : { start: 0, end: 0 };
}

export interface VisibleCellTasks {
  visible: ReadonlyArray<TaskSummary>;
  /** Cards left out because the column is collapsed. */
  hiddenCount: number;
}

/**
 * The cards a cell renders. A collapsed column keeps the first few, plus any of `keepIds` that fall
 * past them (the selected card, the card being dragged) so those are never hidden.
 */
export function visibleCellTasks(
  tasks: ReadonlyArray<TaskSummary>,
  collapsed: boolean,
  keepIds: ReadonlyArray<string | null>,
): VisibleCellTasks {
  if (!collapsed || tasks.length <= COLUMN_PREVIEW_COUNT) return { visible: tasks, hiddenCount: 0 };
  const visible = tasks.slice(0, COLUMN_PREVIEW_COUNT);
  for (const task of tasks.slice(COLUMN_PREVIEW_COUNT)) if (keepIds.includes(task.id)) visible.push(task);
  return { visible, hiddenCount: tasks.length - visible.length };
}

/** True when any cell in the row is long enough to get a collapse toggle row. */
export function laneHasCollapsibleCell(cells: LaneCells): boolean {
  return STATUS_ORDER.some((status) => cells[status].length > COLUMN_PREVIEW_COUNT);
}

/**
 * Whether a task belongs in the priority lane, when the lane is on: a priority task that isn't an epic, archived or
 * Done. Finished work goes back to its project, so the lane only holds what is still open.
 */
export function isInPriorityLane(task: TaskSummary): boolean {
  return task.priority && task.kind !== "epic" && !task.archivedAt && task.status !== "done";
}

export interface BoardFilters {
  /** `?project=` ids: only these projects' lanes. Unknown ids are ignored, and none (or none known) shows every project. */
  projectIds: ReadonlyArray<string>;
  search: string;
  /** What the server found by description for this search, by task id. */
  descriptions?: ReadonlyMap<string, string>;
  attentionOnly: boolean;
  /** Only cards with at least one PR link. */
  hasPrOnly: boolean;
  /** `?labels=`: only cards with any of these labels; empty shows all. */
  labels: ReadonlyArray<string>;
  /** `?epic=` id: only that epic's band; unknown ids are ignored. */
  epicId?: string | null;
  /** Only In Progress cards. */
  inProgressOnly?: boolean;
  /** The filters that look at the card itself, never at its epic. */
  taskFilters?: TaskOwnFilters;
  /** The time that date filters count from. Only read with one set. */
  now?: number;
  /** Priority tasks gather in a lane above the projects instead of showing in their own. */
  priorityLane?: boolean;
}

export function ticketKeys(task: TaskSummary): string[] {
  const keys: string[] = [];
  for (const link of task.links) if (link.kind === "ticket") keys.push(link.ref.key);
  return keys;
}

/** Matches a card against a search: every word and `"quoted phrase"` in it. */
export const matchesTaskSearch = (task: TaskSummary, search: string): boolean =>
  searchWords(search).every((word) => cardSays(task, word));

/** The board's tasks with the archived ones that Show archived adds. The board's own copy wins if a task is in both. */
export function withArchived(
  tasks: ReadonlyArray<TaskSummary>,
  archived: ReadonlyArray<TaskSummary> = [],
): ReadonlyArray<TaskSummary> {
  if (archived.length === 0) return tasks;
  const active = new Set(tasks.map((task) => task.id));
  return [...tasks, ...archived.filter((task) => !active.has(task.id))];
}

function emptyCells(): Record<TaskStatus, TaskSummary[]> {
  return { backlog: [], planned: [], in_progress: [], review: [], done: [] };
}

function sortCells(cells: Record<TaskStatus, TaskSummary[]>, sorts: ColumnSorts): Record<TaskStatus, TaskSummary[]> {
  for (const status of STATUS_ORDER) cells[status].sort(columnComparator(columnSortFor(sorts, status)));
  return cells;
}

/**
 * Groups the board into one lane per project (in project order). Each epic gets a band holding its children
 * in five cells, and the other cards fill the lane's own five cells. A Done epic gets no band: it joins the
 * lane's Done cell as one card (newest-first by when it finished) and its children go in `epicChildren`.
 * Each column is ordered by its sort in `sorts` (see columnSort.logic): by default by position, except Done which is
 * newest-first by when cards finished. With a text, attention, PR or label filter active, a band keeps the children
 * that match (all of them when the epic itself matches), and lanes without a match are dropped so results
 * are easy to scan. `archived` tasks (Show archived) join their lanes; the snapshot's copy wins if a task
 * is in both.
 *
 * With `priorityLane`, the board's open priority tasks (not archived, not epics, not Done) leave their projects for a lane in
 * front of them, whatever project is scoped to. The card filters still apply to them. They stay grouped by project
 * there, each project's cards in the column's sort.
 */
export function buildLanes(
  board: BoardSnapshot,
  filters: BoardFilters,
  archived: ReadonlyArray<TaskSummary> = [],
  sorts: ColumnSorts = {},
): Lane[] {
  const known = filters.projectIds.filter((id) => board.projects.some((p) => p.id === id));
  const scoped = known.length > 0 ? new Set(known) : null;
  const tasks = withArchived(board.tasks, archived);
  const epicFilter =
    filters.epicId && tasks.some((t) => t.id === filters.epicId && t.kind === "epic") ? filters.epicId : null;
  const words = searchWords(filters.search);
  const now = filters.now ?? 0;
  // Whether anything but the chosen epic narrows the board.
  const narrowed =
    words.length > 0 ||
    filters.attentionOnly ||
    filters.hasPrOnly ||
    filters.labels.length > 0 ||
    filters.inProgressOnly === true ||
    (filters.taskFilters !== undefined && hasTaskOwnFilters(filters.taskFilters));
  const filtering = narrowed || epicFilter !== null;
  // The filters that look at a card itself: In progress, and all of `taskFilters`, what is left out apart from the rest.
  const wanted = filters.taskFilters && { ...filters.taskFilters, excluded: [] };
  const passesTaskFilters = (task: TaskSummary) =>
    (!filters.inProgressOnly || task.status === "in_progress") && (!wanted || matchesTaskOwnFilters(task, wanted, now));
  const leftOut = (task: TaskSummary) => filters.taskFilters !== undefined && isLeftOut(task, filters.taskFilters, now);
  // Epics a minus filter took tasks from that the other filters keep.
  const emptied = new Set<string>();
  // An epic with no matching children shows only when it passes the filters itself. Those for tasks alone (tier, Sail,
  // blocked, priority) it never does: an epic has no tier or flag of its own, so it would pass "No tier" and "Default"
  // and leave an empty band. For the same reason it goes when a minus filter took its tasks.
  const epicOk = (epic: TaskSummary) =>
    passesTaskFilters(epic) &&
    !leftOut(epic) &&
    (!filters.taskFilters || !hasTaskOnlyFilters(filters.taskFilters)) &&
    !emptied.has(epic.id);
  const inPriorityLane = (task: TaskSummary) => filters.priorityLane === true && isInPriorityLane(task);
  const matchesBesidesWords = (task: TaskSummary) =>
    (!filters.attentionOnly || task.attention.length > 0) &&
    (!filters.hasPrOnly || hasPr(task)) &&
    (!filters.labels.length || task.labels.some((label) => filters.labels.includes(label)));
  const matches = (task: TaskSummary) => matchesBesidesWords(task) && words.every((word) => cardSays(task, word));
  // A description is about its own task: an epic found by its description shows, but doesn't bring its tasks along.
  const found = (task: TaskSummary) =>
    matches(task) || (filters.descriptions?.has(task.id) === true && matchesBesidesWords(task));

  const epics = new Map<string, TaskSummary>();
  for (const task of tasks) {
    if (task.kind !== "epic" || (scoped && !scoped.has(task.projectId))) continue;
    if (epicFilter && task.id !== epicFilter) continue;
    epics.set(task.id, task);
  }
  const bandCells = new Map<string, Record<TaskStatus, TaskSummary[]>>();
  const looseCells = new Map<string, Record<TaskStatus, TaskSummary[]>>();
  const allEpics = new Map(tasks.filter((t) => t.kind === "epic").map((t) => [t.id, t]));
  const priorityCells = emptyCells();
  let priorityCount = 0;
  const projectOrder = new Map(board.projects.map((p, index) => [p.id, index]));
  for (const task of tasks) {
    if (task.kind === "epic" || !passesTaskFilters(task)) continue;
    if (leftOut(task)) {
      const epic = task.parent ? allEpics.get(task.parent.id) : undefined;
      // One found by its description alone never had its tasks along, so it stands without them.
      if (epic && matches(epic)) emptied.add(epic.id);
      continue;
    }
    if (inPriorityLane(task)) {
      // An epic's filter and its card filters look at the epic the task is in, which may be in another project.
      const epic = task.parent ? allEpics.get(task.parent.id) : undefined;
      if (epicFilter && task.parent?.id !== epicFilter) continue;
      if (!found(task) && !(epic && matches(epic))) continue;
      priorityCells[task.status].push(task);
      priorityCount++;
      continue;
    }
    if (scoped && !scoped.has(task.projectId)) continue;
    const epic = task.parent ? epics.get(task.parent.id) : undefined;
    if (epicFilter && !epic) continue;
    if (!found(task) && !(epic && matches(epic))) continue;
    const [target, key] = epic ? [bandCells, epic.id] : [looseCells, task.projectId];
    let cells = target.get(key);
    if (!cells) target.set(key, (cells = emptyCells()));
    cells[task.status].push(task);
  }

  const bandsByProject = new Map<string, EpicBand[]>();
  const childrenByProject = new Map<string, Record<string, ReadonlyArray<TaskSummary>>>();
  // By number: an epic's position belongs to its derived column and resets whenever that changes.
  for (const epic of [...epics.values()].sort((a, b) => a.number - b.number)) {
    const cells = bandCells.get(epic.id);
    // With no matching children, an epic shows only when it matches the filters itself. The one filtered to is there for
    // its tasks, so it stays empty only when no other filter is what left it so.
    if (!cells && filtering && (epicFilter === null ? !(found(epic) && epicOk(epic)) : narrowed)) continue;
    const resolved = sortCells(cells ?? emptyCells(), sorts);
    // A finished epic would stack above everything in Done, so it is one card there instead. Filtered to
    // (`?epic=`), it keeps its band: the filter is for looking at its tasks.
    if (epic.status === "done" && epicFilter !== epic.id) {
      let loose = looseCells.get(epic.projectId);
      if (!loose) looseCells.set(epic.projectId, (loose = emptyCells()));
      loose.done.push(epic);
      const children = childrenByProject.get(epic.projectId) ?? {};
      children[epic.id] = STATUS_ORDER.flatMap((status) => resolved[status]);
      childrenByProject.set(epic.projectId, children);
      continue;
    }
    const bands = bandsByProject.get(epic.projectId) ?? [];
    bands.push({ id: epic.id, epic, cells: resolved, ...bandSpan(resolved) });
    bandsByProject.set(epic.projectId, bands);
  }

  const lanes: Lane[] = [];
  if (priorityCount > 0) {
    const rank = (task: TaskSummary) => projectOrder.get(task.projectId) ?? 0;
    for (const status of STATUS_ORDER)
      priorityCells[status].sort(priorityLaneComparator(columnSortFor(sorts, status), rank));
    lanes.push({ priority: true, project: PRIORITY_PROJECT, bands: [], cells: priorityCells, epicChildren: {} });
  }
  for (const project of board.projects) {
    if (scoped && !scoped.has(project.id)) continue;
    const cells = looseCells.get(project.id);
    const bands = bandsByProject.get(project.id) ?? [];
    if (!cells && bands.length === 0 && filtering) continue;
    lanes.push({
      project,
      bands,
      cells: sortCells(cells ?? emptyCells(), sorts),
      epicChildren: childrenByProject.get(project.id) ?? {},
    });
  }
  return lanes;
}

/** Cards per column across a lane's bands and loose cells. */
export function laneCounts(lane: Pick<Lane, "project" | "bands" | "cells">): Record<TaskStatus, number> {
  const counts = { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 0 };
  for (const row of laneRows(lane)) for (const status of STATUS_ORDER) counts[status] += row.cells[status].length;
  return counts;
}

export function columnCounts(lanes: ReadonlyArray<Lane>): Record<TaskStatus, number> {
  const counts = { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 0 };
  for (const lane of lanes) {
    const own = laneCounts(lane);
    for (const status of STATUS_ORDER) counts[status] += own[status];
  }
  return counts;
}

function sameItems<T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function reuseChildren(old: Lane["epicChildren"], next: Lane["epicChildren"]): Lane["epicChildren"] {
  const ids = Object.keys(next);
  const merged = Object.fromEntries(
    ids.map((id) => [id, old[id] && sameItems(old[id], next[id]!) ? old[id] : next[id]!]),
  );
  return ids.length === Object.keys(old).length && ids.every((id) => merged[id] === old[id]) ? old : merged;
}

/** `old` when every cell holds the same cards, else `next` with its unchanged cells taken from `old`. */
function reuseCells(old: LaneCells, next: LaneCells): LaneCells {
  const cells: Record<TaskStatus, ReadonlyArray<TaskSummary>> = { ...next };
  let changed = false;
  for (const status of STATUS_ORDER) {
    if (sameItems(old[status], next[status])) cells[status] = old[status];
    else changed = true;
  }
  return changed ? cells : old;
}

/**
 * Reuses the previous lane, band, cell and array objects wherever their contents are unchanged, so
 * memoized lanes and cells skip re-rendering when an event touches some other part of the board.
 */
export function reuseUnchangedLanes(previous: ReadonlyArray<Lane>, next: Lane[]): Lane[] {
  const previousById = new Map(previous.map((lane) => [lane.project.id, lane]));
  return next.map((lane) => {
    const old = previousById.get(lane.project.id);
    if (!old) return lane;
    const cells = reuseCells(old.cells, lane.cells);
    const oldBands = new Map(old.bands.map((band) => [band.id, band]));
    const bands = lane.bands.map((band) => {
      const was = oldBands.get(band.id);
      if (!was) return band;
      const bandCells = reuseCells(was.cells, band.cells);
      const same =
        bandCells === was.cells && was.epic === band.epic && was.start === band.start && was.end === band.end;
      return same ? was : { ...band, cells: bandCells };
    });
    const sameBands = sameItems(old.bands, bands);
    const epicChildren = reuseChildren(old.epicChildren, lane.epicChildren);
    if (cells === old.cells && sameBands && epicChildren === old.epicChildren && old.project === lane.project) {
      return old;
    }
    return { ...lane, cells, bands: sameBands ? old.bands : bands, epicChildren };
  });
}

/** Errors outrank warnings. */
export function topAttention(reasons: ReadonlyArray<AttentionReason>): AttentionReason | null {
  return reasons.find((r) => r.severity === "error") ?? reasons[0] ?? null;
}

const ATTENTION_LABELS: Record<AttentionReason["kind"], string> = {
  blocked_step: "Blocked",
  pr_checks_failing: "Checks failing",
  pr_changes_requested: "Changes requested",
  pr_conflict: "Conflict",
  session_needs_input: "Needs input",
  session_failed: "Session failed",
  review_stalled: "Needs review",
  review_stuck: "Review stuck",
  review_failed: "Review failed",
  review_unattended: "Review findings",
  import_failed: "Import failed",
  sail: "Sail",
  agent_request: "Asked for you",
  machine_disconnected: "Disconnected",
  choose_machine: "Choose a machine",
};

/**
 * The short label for a reason's chip. A failed session takes its message, which names it as its provider does
 * ("Thread failed" for T3 Code); the other messages carry detail (a PR number, a step) the chip has no room for.
 */
export function attentionLabel(reason: Pick<AttentionReason, "kind" | "message">): string {
  return reason.kind === "session_failed" ? reason.message : ATTENTION_LABELS[reason.kind];
}

/**
 * The line under a Needs attention row: the reason's message without the words its badge already says ("Blocked: Agree
 * limits" under a Blocked badge reads "Agree limits"), or null when it would only repeat the badge.
 */
export function attentionDetail(reason: Pick<AttentionReason, "kind" | "message">): string | null {
  // Choose a machine is the whole prompt, and its card says it too.
  if (reason.kind === "choose_machine") return null;
  const label = attentionLabel(reason);
  const message = reason.message.trim();
  if (message.toLowerCase() === label.toLowerCase()) return null;
  const prefix = `${label}: `;
  if (message.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = message.slice(prefix.length);
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  return message;
}

/** One row of the sidebar's "Needs attention" list: a task, or a T3 thread several tasks share. */
export type AttentionItem =
  | { type: "task"; key: string; task: TaskSummary; reasons: ReadonlyArray<AttentionReason> }
  | {
      type: "thread";
      key: string;
      title: string;
      severity: AttentionReason["severity"];
      reason: AttentionReason;
      /** Every task linked to the thread that it needs the user for, in board order. */
      tasks: ReadonlyArray<TaskSummary>;
    };

function itemSeverity(item: AttentionItem): number {
  return item.type === "thread"
    ? item.severity === "error"
      ? 0
      : 1
    : item.reasons.some((r) => r.severity === "error")
      ? 0
      : 1;
}

function itemUpdatedAt(item: AttentionItem): string {
  return item.type === "task"
    ? item.task.updatedAt
    : item.tasks.reduce((m, t) => (t.updatedAt > m ? t.updatedAt : m), "");
}

/**
 * Items for the sidebar's "Needs attention" list: errors first, then most recently updated. Tasks linked to the
 * same T3 thread (a bulk planning session) that is waiting or failed collapse into one thread item, so one question
 * is one row. A grouped task that has another reason too keeps its own row for that reason; a thread with a single
 * task stays a task row. Grouping follows the reasons, not the links' statuses, so a thread whose flag the user
 * dismissed on a task doesn't bring that task back.
 */
export function attentionItems(tasks: ReadonlyArray<TaskSummary>): AttentionItem[] {
  const flagged = tasks.filter((task) => task.attention.length > 0);
  type Member = { task: TaskSummary; reason: AttentionReason };
  const byThread = new Map<string, { title: string; members: Member[] }>();
  for (const task of flagged) {
    for (const reason of task.attention) {
      if (reason.kind !== "session_needs_input" && reason.kind !== "session_failed") continue;
      const link = task.links.find((l) => sessionReasonKey(l.id) === reason.key);
      if (link?.kind !== "t3_thread" || !link.snapshot) continue;
      const key = `${link.ref.environmentId}:${link.ref.threadId}`;
      const group = byThread.get(key) ?? { title: link.snapshot.title, members: [] };
      group.members.push({ task, reason });
      byThread.set(key, group);
    }
  }
  // The reasons a thread row stands for, so their tasks' own rows leave them out.
  const grouped = new Set<AttentionReason>();
  const items: AttentionItem[] = [];
  for (const [key, group] of byThread) {
    if (group.members.length < 2) continue;
    const { reason } = group.members.find((m) => m.reason.kind === "session_failed") ?? group.members[0]!;
    for (const m of group.members) grouped.add(m.reason);
    items.push({
      type: "thread",
      key,
      title: group.title,
      severity: reason.severity,
      reason,
      tasks: group.members.map((m) => m.task),
    });
  }
  for (const task of flagged) {
    const reasons = task.attention.filter((r) => !grouped.has(r));
    if (reasons.length > 0) items.push({ type: "task", key: task.id, task, reasons });
  }
  return items.sort((a, b) => {
    const at = itemUpdatedAt(a);
    const bt = itemUpdatedAt(b);
    return itemSeverity(a) - itemSeverity(b) || (at < bt ? 1 : at > bt ? -1 : 0);
  });
}

/** Open (not Done) task counts per project, for the sidebar project list. Epics only group tasks, so they don't count. */
export function openTaskCounts(tasks: ReadonlyArray<TaskSummary>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks)
    if (task.status !== "done" && task.kind !== "epic")
      counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
  return counts;
}

/** What the card's screenshots mark says: only in Review, where the change waits to be looked at; null without any. */
export function screenshotsLabel(task: Pick<TaskSummary, "status" | "screenshots">): string | null {
  if (task.status !== "review" || !task.screenshots) return null;
  return `${task.screenshots} ${task.screenshots === 1 ? "screenshot" : "screenshots"}`;
}
