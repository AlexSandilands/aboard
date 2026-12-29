import {
  searchWords,
  waitsToStart,
  type AttentionReason,
  type BoardSnapshot,
  type EpicRollup,
  type PrSnapshot,
  type TaskLink,
  type TaskStatus,
  type TaskSummary,
} from "@repo/contracts";
import {
  buildLanes,
  laneRows,
  STATUS_ORDER,
  topAttention,
  type BoardFilters,
  type Lane,
} from "~/components/board/board.logic";
import type { FilterState } from "~/components/board/boardFilters.logic";
import {
  byNewestCreated,
  byPosition,
  columnComparator,
  columnSortFor,
  type ColumnSorts,
} from "~/components/board/columnSort.logic";
import { blockedLabel } from "~/components/board/dependencies.logic";
import { REVEAL_EXPIRY_MS } from "~/components/board/reveal.logic";
import { filterTerms } from "~/components/filter/filterTerms.logic";

/** The list's tasks, by status, in the order they show. */
export type ListGroups = Readonly<Record<TaskStatus, ReadonlyArray<TaskSummary>>>;

const emptyGroups = (): Record<TaskStatus, TaskSummary[]> => ({
  backlog: [],
  planned: [],
  in_progress: [],
  review: [],
  done: [],
});

/**
 * The board's lanes as one list per status: loose cards, the tasks in epic bands and those of finished epics together,
 * without the epics, which only group. Priority tasks come first, then the column's own sort. A hand-made order means
 * something within one project only, so there the projects follow each other as their lanes do (`projectIds`).
 */
export function listGroups(
  lanes: ReadonlyArray<Lane>,
  sorts: ColumnSorts,
  projectIds: ReadonlyArray<string>,
): ListGroups {
  const groups = emptyGroups();
  for (const lane of lanes) {
    for (const row of laneRows(lane))
      for (const status of STATUS_ORDER)
        for (const task of row.cells[status]) if (task.kind !== "epic") groups[status].push(task);
    for (const children of Object.values(lane.epicChildren))
      for (const task of children) groups[task.status].push(task);
  }
  const rank = new Map(projectIds.map((id, index) => [id, index]));
  const rankOf = (task: TaskSummary) => rank.get(task.projectId) ?? 0;
  for (const status of STATUS_ORDER) {
    const sort = columnSortFor(sorts, status);
    const compare =
      sort === "manual"
        ? (a: TaskSummary, b: TaskSummary) => rankOf(a) - rankOf(b) || byPosition(a, b)
        : columnComparator(sort);
    groups[status].sort((a, b) => Number(isStarred(b)) - Number(isStarred(a)) || compare(a, b));
  }
  return groups;
}

/** Whether a task's priority puts it first. A finished one is ordered like the rest, as on the board. */
const isStarred = (task: TaskSummary) => task.priority && task.status !== "done";

const NO_TASKS: ReadonlyArray<TaskSummary> = [];

/**
 * What a search finds outside the chosen projects, under the same filters, in the order of the columns. None without a
 * search, or while every project is shown.
 */
export function otherProjectMatches(
  board: BoardSnapshot,
  filters: BoardFilters,
  archived: ReadonlyArray<TaskSummary> | undefined,
  sorts: ColumnSorts,
): ReadonlyArray<TaskSummary> {
  if (searchWords(filters.search).length === 0 || filters.projectIds.length === 0) return NO_TASKS;
  const others = board.projects.filter((p) => !filters.projectIds.includes(p.id)).map((p) => p.id);
  // No ids would mean every project.
  if (others.length === 0) return NO_TASKS;
  const lanes = buildLanes(board, { ...filters, projectIds: others }, archived, sorts);
  return flattenGroups(listGroups(lanes, sorts, others));
}

export const flattenGroups = (groups: ListGroups): ReadonlyArray<TaskSummary> =>
  STATUS_ORDER.flatMap((status) => groups[status]);

export const groupsCount = (groups: ListGroups): number =>
  STATUS_ORDER.reduce((count, status) => count + groups[status].length, 0);

/** How many tasks lanes hold, those of finished epics too but not the epics. */
export function laneTaskCount(lanes: ReadonlyArray<Lane>): number {
  let count = 0;
  for (const lane of lanes) {
    for (const row of laneRows(lane))
      for (const status of STATUS_ORDER) for (const task of row.cells[status]) if (task.kind !== "epic") count++;
    for (const children of Object.values(lane.epicChildren)) count += children.length;
  }
  return count;
}

/** How many tasks a view shows with these filters: the board, or the list with what a search finds in other projects. */
export const shownTaskCount = (
  view: TasksView,
  board: BoardSnapshot,
  filters: BoardFilters,
  archived?: ReadonlyArray<TaskSummary>,
): number =>
  laneTaskCount(buildLanes(board, { ...filters, priorityLane: view === "board" }, archived)) +
  (view === "list" ? otherProjectMatches(board, filters, archived, {}).length : 0);

/** `next` with every status whose tasks are the same as before taken from `previous`, so its rows aren't drawn again. */
export function reuseUnchangedGroups(previous: ListGroups, next: ListGroups): ListGroups {
  const groups: Record<TaskStatus, ReadonlyArray<TaskSummary>> = { ...next };
  let changed = false;
  for (const status of STATUS_ORDER) {
    const [was, is] = [previous[status], next[status]];
    if (was.length === is.length && was.every((task, index) => task === is[index])) groups[status] = was;
    else changed = true;
  }
  return changed ? groups : previous;
}

/**
 * Whether search or filters leave tasks out. Show archived adds some instead, and a typed filter with a mistake in it
 * does nothing.
 */
export const isNarrowed = (filters: FilterState): boolean =>
  searchWords(filters.text).length > 0 ||
  filterTerms({ filters: { ...filters, archived: false }, projectIds: [] }).length > 0;

/** Other projects' matches that a tab shows: its own status's. */
export const othersUnder = (others: ReadonlyArray<TaskSummary>, tab: ListTab): ReadonlyArray<TaskSummary> =>
  tab === "all" ? others : others.filter((task) => task.status === tab);

/**
 * Why a status shows no tasks: the filters are to blame only where they leave nothing in any status, of the chosen
 * projects or of the others a search looks in.
 */
export const emptyBecause = (
  groups: ListGroups,
  others: ReadonlyArray<TaskSummary>,
  narrowed: boolean,
): "status" | "filters" => (narrowed && groupsCount(groups) + others.length === 0 ? "filters" : "status");

/** `text` cut at every place a word of `search` occurs, whatever its case. */
export function splitMatches(text: string, search: string): Array<{ text: string; match: boolean }> {
  // The longest first: of "pay" and "payment", the latter marks all it can.
  const words = searchWords(search).sort((a, b) => b.length - a.length);
  if (words.length === 0) return [{ text, match: false }];
  const any = new RegExp(`(${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return text.split(any).flatMap((part, index) => (part ? [{ text: part, match: index % 2 === 1 }] : []));
}

/** What a tab's dot says: the worst of what its tasks need the user for, or null. Finished tasks don't count. */
export function attentionDot(tasks: ReadonlyArray<TaskSummary>): AttentionReason["severity"] | null {
  let dot: AttentionReason["severity"] | null = null;
  for (const task of tasks) {
    if (task.status === "done") continue;
    if (task.attention.some((reason) => reason.severity === "error")) return "error";
    if (task.attention.length > 0 || waitsToStart(task)) dot = "warning";
  }
  return dot;
}

/** A tab's count and dot, for all it lists: the chosen projects' tasks and the other projects' matches under them. */
export function tabTotals(groups: ListGroups, others: ReadonlyArray<TaskSummary>, tab: ListTab) {
  const listed = [...(tab === "all" ? flattenGroups(groups) : groups[tab]), ...othersUnder(others, tab)];
  return { count: listed.length, dot: attentionDot(listed) };
}

/** What is going on with a task, the one thing that matters most: it needs the user, an agent works on it, or it waits. */
export type TaskNow =
  | { kind: "attention"; reason: AttentionReason }
  /** Sail is on for it, and it waits for the owner's yes. */
  | { kind: "approval" }
  | { kind: "working" }
  | { kind: "blocked"; label: string };

/** `sailRuns`: whether a Sail run is working on the task. */
export function taskNow(task: TaskSummary, sailRuns: boolean): TaskNow | null {
  const reason = topAttention(task.attention);
  if (reason) return { kind: "attention", reason };
  if (waitsToStart(task)) return { kind: "approval" };
  if (sailRuns || task.links.some(isBusyLink)) return { kind: "working" };
  const label = blockedLabel(task);
  return label ? { kind: "blocked", label } : null;
}

/** Whether the link is a thread or session with an agent at work in it. */
const isBusyLink = (link: TaskLink): boolean =>
  (link.kind === "t3_thread" && link.snapshot?.status === "working") ||
  (link.kind === "agent_session" && link.snapshot?.status === "busy");

/** The columns of a computer's list that its headings sort by. */
export type ListColumn = "number" | "task" | "progress" | "now" | "labels" | "pr" | "updated";
export type SortDirection = "asc" | "desc";

/** The order a heading was clicked for. The list's own: the board's columns keep theirs. */
export interface ListSort {
  column: ListColumn;
  direction: SortDirection;
}

/** What a task has in a column, to compare by, or null for nothing. `sailRuns`: whether a Sail run is working on it. */
type SortKey = (task: TaskSummary, sailRuns: boolean) => string | number | null;

const NOW_RANK: Record<TaskNow["kind"], number> = { attention: 1, approval: 2, working: 3, blocked: 4 };

/** What needs the user most is lowest, so that it comes first as the column is sorted upwards. */
const nowKey: SortKey = (task, sailRuns) => {
  const now = taskNow(task, sailRuns);
  if (!now) return null;
  return now.kind === "attention" && now.reason.severity === "error" ? 0 : NOW_RANK[now.kind];
};

const PR_RANK: Record<PrSnapshot["state"], number> = { open: 0, draft: 1, merged: 2, closed: 3 };
/** One whose state was never read. */
const PR_UNKNOWN = 4;

/** By the pull request the row shows, a task's first. */
const prKey: SortKey = ({ links }) => {
  const pr = links.find((link) => link.kind === "pr");
  if (!pr) return null;
  return pr.snapshot ? PR_RANK[pr.snapshot.state] : PR_UNKNOWN;
};

/** Each column's key, and the direction its first click sorts in: the one most wanted of it. */
const SORT_COLUMNS: Record<ListColumn, { first: SortDirection; key: SortKey }> = {
  number: { first: "desc", key: (task) => task.number },
  task: { first: "asc", key: (task) => task.title },
  progress: { first: "desc", key: ({ progress: { done, total } }) => (total > 0 ? done / total : null) },
  now: { first: "asc", key: nowKey },
  labels: { first: "asc", key: (task) => task.labels[0] ?? null },
  pr: { first: "asc", key: prKey },
  updated: { first: "desc", key: (task) => Date.parse(task.updatedAt) },
};

/** Ignores case, and reads the numbers in a title as numbers: "Step 9" comes before "step 10". */
const byText = new Intl.Collator(undefined, { numeric: true, sensitivity: "accent" });

/**
 * The tasks in a heading's order, by that column alone: neither priority nor the project counts. Those with nothing in
 * the column go last in both directions, and ties to the newest created. Without a sort they stay as they are.
 */
export function sortTasks(
  tasks: ReadonlyArray<TaskSummary>,
  sort: ListSort | null,
  sailRuns: (taskId: string) => boolean,
): ReadonlyArray<TaskSummary> {
  if (!sort) return tasks;
  const { key } = SORT_COLUMNS[sort.column];
  const sign = sort.direction === "asc" ? 1 : -1;
  return tasks
    .map((task) => ({ task, key: key(task, sailRuns(task.id)) }))
    .sort((a, b) => {
      const ties = () => byNewestCreated(a.task, b.task) || byPosition(a.task, b.task);
      if (a.key === null || b.key === null) return Number(a.key === null) - Number(b.key === null) || ties();
      const order = typeof a.key === "string" ? byText.compare(a.key, String(b.key)) : a.key - Number(b.key);
      return sign * order || ties();
    })
    .map(({ task }) => task);
}

/** The same for every status, each on its own. */
export function sortGroups(
  groups: ListGroups,
  sort: ListSort | null,
  sailRuns: (taskId: string) => boolean,
): ListGroups {
  if (!sort) return groups;
  const sorted: Record<TaskStatus, ReadonlyArray<TaskSummary>> = { ...groups };
  for (const status of STATUS_ORDER) sorted[status] = sortTasks(groups[status], sort, sailRuns);
  return sorted;
}

/** What a click on a heading does: sorts by it, then the other way round, then back to the board's order (null). */
export function nextListSort(sort: ListSort | null, column: ListColumn): ListSort | null {
  const { first } = SORT_COLUMNS[column];
  if (sort?.column !== column) return { column, direction: first };
  return sort.direction === first ? { column, direction: first === "asc" ? "desc" : "asc" } : null;
}

/** The button a phone's card has for what the task needs, or null when nothing in the app answers it at once. */
export type NeedAction = { kind: "approve" } | { kind: "answer" } | { kind: "pr"; url: string };

export function needAction(task: TaskSummary, now: TaskNow | null): NeedAction | null {
  if (now?.kind === "approval") return { kind: "approve" };
  if (now?.kind !== "attention") return null;
  switch (now.reason.kind) {
    case "session_needs_input":
    case "agent_request":
    case "blocked_step":
      return { kind: "answer" };
    case "pr_checks_failing":
    case "pr_changes_requested":
    case "pr_conflict": {
      // The reason's key names the pull request it is about: a task can have several.
      const { key } = now.reason;
      const link = task.links.find((l) => l.kind === "pr" && key.startsWith(`pr:${l.id}:`));
      return link ? { kind: "pr", url: link.url } : null;
    }
    default:
      return null;
  }
}

/** Whether a move out of Backlog opens the plan's editor first: a task leaves it only with a plan. A person's needs none. */
export const needsPlanToMove = (task: Pick<TaskSummary, "status" | "progress" | "manual">): boolean =>
  task.status === "backlog" && task.progress.total === 0 && !task.manual;

/** The step a task is at or starts with. Once the work is in review, its plan has nothing more to say. */
export const shownStep = (task: TaskSummary): string | null =>
  task.status === "review" || task.status === "done" ? null : (task.currentStep?.title ?? null);

/** "2 of 5 done · 1 in review · 1 in progress", without what there is none of. */
export function epicSummary({ total, byStatus }: Pick<EpicRollup, "total" | "byStatus">): string {
  if (total === 0) return "No tasks yet";
  return [
    `${byStatus.done} of ${total} done`,
    ...(byStatus.review ? [`${byStatus.review} in review`] : []),
    ...(byStatus.in_progress ? [`${byStatus.in_progress} in progress`] : []),
  ].join(" · ");
}

/** The statuses whose sections the user folded (true) or unfolded (false); one left out has its default. */
export type FoldedStatuses = Readonly<Partial<Record<TaskStatus, boolean>>>;

/** Finished work starts folded, except in a narrowed list: what a search finds should be seen. */
const foldedByDefault = (status: TaskStatus, narrowed: boolean) => status === "done" && !narrowed;

export const isFolded = (folded: FoldedStatuses, status: TaskStatus, narrowed: boolean): boolean =>
  folded[status] ?? foldedByDefault(status, narrowed);

/** Folds or unfolds a section. One put back as it is by default isn't stored, so the default applies again. */
export function withFolded(
  folded: FoldedStatuses,
  status: TaskStatus,
  value: boolean,
  narrowed: boolean,
): FoldedStatuses {
  const { [status]: _, ...rest } = folded;
  return value === foldedByDefault(status, narrowed) ? rest : { ...rest, [status]: value };
}

/** How the board's tasks are shown: as columns, or as a list. */
export type TasksView = "board" | "list";

/** What a device keeps of the view, for every board alike. */
export interface SavedListView {
  /** Null until the user picks one: a narrow window then shows the list and a wide one the board (`useTasksView`). */
  view: TasksView | null;
  /** The sections folded or unfolded by hand. */
  folded: FoldedStatuses;
  /** Shorter rows, on a phone instead of cards. */
  compact: boolean;
  /** The heading a computer's list is sorted by, or null for the board's order. */
  sort: ListSort | null;
}

/** A stored sort, or null when it isn't one the list has. */
function readListSort(stored: unknown): ListSort | null {
  const { column, direction } = (stored ?? {}) as Partial<Record<keyof ListSort, unknown>>;
  if (typeof column !== "string" || !Object.hasOwn(SORT_COLUMNS, column)) return null;
  return direction === "asc" || direction === "desc" ? { column: column as ListColumn, direction } : null;
}

/** A device's stored view. Stored data is untrusted: what isn't known falls back to the default. */
export function readListView(stored: unknown): SavedListView {
  const saved = (stored ?? {}) as Partial<Record<keyof SavedListView, unknown>>;
  const folds = (saved.folded ?? {}) as Partial<Record<TaskStatus, unknown>>;
  return {
    view: saved.view === "board" || saved.view === "list" ? saved.view : null,
    folded: Object.fromEntries(
      STATUS_ORDER.flatMap((status) => (typeof folds[status] === "boolean" ? [[status, folds[status]]] : [])),
    ),
    compact: saved.compact === true,
    sort: readListSort(saved.sort),
  };
}

/** The tab a computer's list shows: one status, or all of them in sections. */
export type ListTab = "all" | TaskStatus;

/** The tab a key goes to from `current`, as in any row of tabs (it wraps round), or null when the key isn't one of theirs. */
export function tabAfterKey<Id extends string>(ids: ReadonlyArray<Id>, current: Id, key: string): Id | null {
  const at = ids.indexOf(current);
  const to =
    key === "ArrowRight"
      ? (at + 1) % ids.length
      : key === "ArrowLeft"
        ? (at - 1 + ids.length) % ids.length
        : key === "Home"
          ? 0
          : key === "End"
            ? ids.length - 1
            : -1;
  return ids[to] ?? null;
}

/** Where a task is in the list: its status, and whether it is among the other projects' matches. */
export interface ListPlace {
  status: TaskStatus;
  other: boolean;
}

/** Null when the filters leave the task out. */
export function placeInList(groups: ListGroups, others: ReadonlyArray<TaskSummary>, taskId: string): ListPlace | null {
  for (const status of STATUS_ORDER)
    if (groups[status].some((task) => task.id === taskId)) return { status, other: false };
  const found = others.find((task) => task.id === taskId);
  return found ? { status: found.status, other: true } : null;
}

/** What the list does next to bring a task into view. */
export type ListRevealStep =
  /** Nothing yet: its row isn't drawn. The next change tries again. */
  | { kind: "wait" }
  /** Finished without a scroll: too late, or the task isn't in the list (the filters hide it, or it is archived). */
  | { kind: "drop"; reason: "expired" | "hidden" }
  /** Its tab, section or page isn't showing: turn to it. */
  | { kind: "turn"; place: ListPlace }
  | { kind: "scroll" };

/**
 * The next step for a request to reveal a task (`useReveal`). `showing` says whether a place is on screen (its tab or
 * page on, its section unfolded); `turned` that the list turned to the task's status for this request already, so a list
 * that doesn't follow can't loop.
 */
export function listRevealStep(input: {
  /** Milliseconds since the request was made. */
  age: number;
  place: ListPlace | null;
  showing: (place: ListPlace) => boolean;
  turned: boolean;
  drawn: () => boolean;
}): ListRevealStep {
  if (input.age > REVEAL_EXPIRY_MS) return { kind: "drop", reason: "expired" };
  if (input.place === null) return { kind: "drop", reason: "hidden" };
  if (!input.showing(input.place)) return input.turned ? { kind: "wait" } : { kind: "turn", place: input.place };
  return input.drawn() ? { kind: "scroll" } : { kind: "wait" };
}

/** Which of `count` pages, side by side and each as wide as the box, is the most in view. */
export const pageAt = (scrollLeft: number, width: number, count: number): number =>
  Math.min(Math.max(Math.round(scrollLeft / width), 0), count - 1);
