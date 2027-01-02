import {
  MODEL_TIERS,
  TASK_STATUSES,
  type BoardFilterParams,
  type FilterKey,
  type ModelTier,
  type TaskStatus,
  type TaskSummary,
  FILTER_KEYS,
  asWords,
  closeQuote,
  normalizeLabel,
  needsApproval,
  parseProjectScope,
  readFilterToken,
  searchTokens,
} from "@repo/contracts";
import { formatLabelFilter, parseLabelFilter } from "~/components/labels/labels.logic";
import { localToday } from "~/components/task/dueDate.logic";

/** A task's Sail flag as the `?sail=` filter names it: true is `on`, false is `off`, null is `default`. */
export type SailChoice = "on" | "off" | "default";
/** A task's suggested model tier, or `none` for a task with no tier. */
export type TierChoice = ModelTier | "none";

export const SAIL_CHOICES: ReadonlyArray<{ value: SailChoice; label: string }> = [
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
  { value: "default", label: "Default" },
];

export const TIER_CHOICES: ReadonlyArray<{ value: TierChoice; label: string }> = [
  ...MODEL_TIERS.map(({ value, label }) => ({ value, label })),
  { value: "none", label: "No tier" },
];

/** The yes-or-no filters, as `is:` and `has:` name them in the field. */
export const IS_CHOICES = [
  { value: "attention", label: "Needs attention" },
  { value: "approval", label: "Needs approval" },
  { value: "blocked", label: "Blocked" },
  { value: "priority", label: "Priority" },
  { value: "manual", label: "Manual" },
  { value: "active", label: "In progress, all projects" },
  { value: "archived", label: "Show archived" },
] as const;
export const HAS_CHOICES = [
  { value: "pr", label: "Has PR" },
  { value: "plan", label: "Has plan" },
] as const;

/** One thing left out of the board, its value as the filter's own param writes it (`status` `in_progress`). */
export interface Exclusion {
  key: FilterKey;
  value: string;
}

/**
 * The board's filters, read from its URL params (`BoardFilterParams`). Lists are in the order their choices are
 * listed, so the same filters always make the same URL.
 */
export interface FilterState {
  statuses: ReadonlyArray<TaskStatus>;
  tiers: ReadonlyArray<TierChoice>;
  sail: ReadonlyArray<SailChoice>;
  labels: ReadonlyArray<string>;
  epicId: string | null;
  /** Words to find, all of them. What is written like a filter is in quotes (`asWords`). */
  text: string;
  /** Typed filters that can't be applied, as they were typed. */
  mistakes: string;
  /** What to leave out, by key and then value. */
  excluded: ReadonlyArray<Exclusion>;
  /** How long ago a task may have changed: `<7d`, `>30d` or null. */
  updated: string | null;
  created: string | null;
  /** The same ahead for the due date, or `overdue`. */
  due: string | null;
  attention: boolean;
  /** Only tasks waiting for the owner's approval. */
  approval: boolean;
  hasPr: boolean;
  blocked: boolean;
  priority: boolean;
  manual: boolean;
  hasPlan: boolean;
  /** Only In Progress tasks from every project, whatever the project scope. */
  inProgress: boolean;
  archived: boolean;
}

export const EMPTY_FILTERS: FilterState = {
  statuses: [],
  tiers: [],
  sail: [],
  labels: [],
  epicId: null,
  text: "",
  mistakes: "",
  excluded: [],
  updated: null,
  created: null,
  due: null,
  attention: false,
  approval: false,
  hasPr: false,
  blocked: false,
  priority: false,
  manual: false,
  hasPlan: false,
  inProgress: false,
  archived: false,
};

/** Every param a filter set can hold, `project` included: the keys a view replaces when it is applied. */
export const FILTER_PARAM_KEYS = [
  "project",
  "epic",
  "labels",
  "status",
  "tier",
  "sail",
  "q",
  "mistakes",
  "not",
  "updated",
  "created",
  "due",
  "attention",
  "approval",
  "pr",
  "blocked",
  "priority",
  "manual",
  "plan",
  "inprogress",
  "archived",
] as const satisfies ReadonlyArray<keyof BoardFilterParams>;

const STATUS_VALUES = TASK_STATUSES.map((s) => s.value);
const TIER_VALUES = TIER_CHOICES.map((c) => c.value);
const SAIL_VALUES = SAIL_CHOICES.map((c) => c.value);

/** The listed choices that `value` names, in the list's order. Unknown and repeated names are dropped. */
function parseChoices<T extends string>(value: string | undefined, choices: ReadonlyArray<T>): T[] {
  if (!value) return [];
  const named = new Set(value.split(",").map((part) => part.trim()));
  return choices.filter((choice) => named.has(choice));
}

function formatChoices(chosen: ReadonlyArray<string>): string | undefined {
  return chosen.length ? chosen.join(",") : undefined;
}

const HOURS = { h: 1, d: 24, w: 24 * 7 } as const;

/** `<7d` in hours, with whether it asks for more than that; null for anything else. */
function readSpan(value: string): { more: boolean; hours: number } | null {
  const [, sign, count, unit] = /^([<>])(\d{1,4})([hdw])$/.exec(value) ?? [];
  return sign ? { more: sign === ">", hours: Number(count) * HOURS[unit as keyof typeof HOURS] } : null;
}

export type DateKey = "updated" | "created" | "due";

/** A date filter's value as it is stored, or null when it says no time. */
export function readDate(key: DateKey, value: string | undefined): string | null {
  const text = value?.trim().toLowerCase() ?? "";
  return (key === "due" && text === "overdue") || readSpan(text) ? text : null;
}

/** `is:archived` and `is:active` change what the board covers, so there is nothing for a minus to leave out. */
const NOT_VALUES: Partial<Record<FilterKey, ReadonlyArray<string>>> = {
  status: STATUS_VALUES,
  tier: TIER_VALUES,
  sail: SAIL_VALUES,
  is: IS_CHOICES.map((c) => c.value).filter((value) => value !== "active" && value !== "archived"),
  has: HAS_CHOICES.map((c) => c.value),
};

/** Whether a minus in front of this means something. A project, epic or label may have left the board since. */
export function canExclude({ key, value }: Exclusion): boolean {
  if (key === "updated" || key === "created" || key === "due") return readDate(key, value) === value;
  if (key === "label") return value !== "" && normalizeLabel(value) === value;
  return NOT_VALUES[key]?.includes(value) ?? value !== "";
}

/** In the order of their keys and then values, each once, so the same exclusions always make the same URL. */
export function sortExclusions(excluded: ReadonlyArray<Exclusion>): Exclusion[] {
  const rank = ({ key, value }: Exclusion) => {
    const at = NOT_VALUES[key]?.indexOf(value) ?? 0;
    return `${String(FILTER_KEYS.indexOf(key)).padStart(2, "0")}:${at}:${value}`;
  };
  const byRank = new Map(excluded.map((exclusion) => [rank(exclusion), exclusion]));
  return [...byRank.keys()].sort().map((key) => byRank.get(key)!);
}

function parseExclusions(value: string | undefined): Exclusion[] {
  const pairs = (value ?? "").split(",").flatMap((pair): Exclusion[] => {
    const at = pair.indexOf(":");
    const key = FILTER_KEYS.find((k) => k === pair.slice(0, Math.max(at, 0)).trim());
    return key ? [{ key, value: pair.slice(at + 1).trim() }] : [];
  });
  return sortExclusions(pairs.filter(canExclude));
}

export function readFilters(params: BoardFilterParams): FilterState {
  return {
    statuses: parseChoices(params.status, STATUS_VALUES),
    tiers: parseChoices(params.tier, TIER_VALUES),
    sail: parseChoices(params.sail, SAIL_VALUES),
    labels: parseLabelFilter(params.labels),
    epicId: params.epic || null,
    text: asWords(params.q?.trim() ?? ""),
    mistakes: searchTokens(params.mistakes ?? "")
      .filter((token) => readFilterToken(token))
      .map(closeQuote)
      .join(" "),
    excluded: parseExclusions(params.not),
    updated: readDate("updated", params.updated),
    created: readDate("created", params.created),
    due: readDate("due", params.due),
    attention: params.attention === true,
    approval: params.approval === true,
    hasPr: params.pr === true,
    blocked: params.blocked === true,
    priority: params.priority === true,
    manual: params.manual === true,
    hasPlan: params.plan === true,
    inProgress: params.inprogress === true,
    archived: params.archived === true,
  };
}

const NO_PROJECTS: ReadonlyArray<string> = [];

/** The project scope the board applies: In progress only looks across every project, and the scope waits until it is off. */
export function appliedProjectScope(scope: ReadonlyArray<string>, inProgressOnly: boolean): ReadonlyArray<string> {
  return inProgressOnly ? NO_PROJECTS : scope;
}

/**
 * The params for a filter set, with every unset one left out. Every key is present so a navigation that spreads it
 * over the current search clears what the set doesn't hold.
 */
export function filterParams(filters: FilterState, project?: string | null): BoardFilterParams {
  return {
    project: normalizeProjectScope(project),
    epic: filters.epicId ?? undefined,
    labels: formatLabelFilter(filters.labels),
    status: formatChoices(filters.statuses),
    tier: formatChoices(filters.tiers),
    sail: formatChoices(filters.sail),
    q: filters.text || undefined,
    mistakes: filters.mistakes || undefined,
    not: formatChoices(sortExclusions(filters.excluded).map(({ key, value }) => `${key}:${value}`)),
    updated: filters.updated ?? undefined,
    created: filters.created ?? undefined,
    due: filters.due ?? undefined,
    attention: filters.attention || undefined,
    approval: filters.approval || undefined,
    pr: filters.hasPr || undefined,
    blocked: filters.blocked || undefined,
    priority: filters.priority || undefined,
    manual: filters.manual || undefined,
    plan: filters.hasPlan || undefined,
    inprogress: filters.inProgress || undefined,
    archived: filters.archived || undefined,
  };
}

/** A `?project=` value with repeats and blanks dropped, in the order given. */
function normalizeProjectScope(project: string | null | undefined): string | undefined {
  return parseProjectScope(project ?? undefined).join(",") || undefined;
}

/** The filter params of a search (the board's, or a saved view's), without `task` or anything else, normalised. */
export function normalizeParams(search: BoardFilterParams): BoardFilterParams {
  return filterParams(readFilters(search), search.project);
}

/** Whether two searches hold the same filters, whatever order their lists were written in. */
export function sameFilters(a: BoardFilterParams, b: BoardFilterParams): boolean {
  const left = normalizeParams(a);
  const right = normalizeParams(b);
  // The board writes the projects in lane order, which a saved view doesn't know, so they compare as a set.
  const sameProjects =
    [...parseProjectScope(left.project)].sort().join(",") === [...parseProjectScope(right.project)].sort().join(",");
  return sameProjects && FILTER_PARAM_KEYS.every((key) => key === "project" || left[key] === right[key]);
}

/** The params to put over the current search to turn every filter off but the project scope. */
export function clearedParams(): BoardFilterParams {
  return Object.fromEntries(FILTER_PARAM_KEYS.filter((key) => key !== "project").map((key) => [key, undefined]));
}

/**
 * A search with its filters replaced by a saved view's. A view that names no projects keeps the ones the search has. The
 * rest of the search (the open task) stays.
 */
export function withView<T extends BoardFilterParams>(search: T, view: BoardFilterParams): T {
  return { ...search, ...clearedParams(), ...view, project: view.project ?? search.project };
}

/** Whether a view has nothing to apply, so saving it would save an empty board. */
export function isEmptyView(params: BoardFilterParams): boolean {
  const normalized = normalizeParams(params);
  return FILTER_PARAM_KEYS.every((key) => normalized[key] === undefined);
}

/** The choice a task's Sail flag stands for. */
export function sailChoice(task: Pick<TaskSummary, "sail">): SailChoice {
  return task.sail === true ? "on" : task.sail === false ? "off" : "default";
}

/** Whether a task has a pull request. */
export const hasPr = (task: Pick<TaskSummary, "links">): boolean => task.links.some((link) => link.kind === "pr");

/** `YYYY-MM-DD`, this many days on from today. */
function dayFrom(now: number, days: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return localToday(date);
}

function matchesDate(task: TaskSummary, key: DateKey, value: string, now: number): boolean {
  const span = readSpan(value);
  if (key === "due") {
    // Once the work is finished, its date asks for nothing.
    if (!task.dueDate || task.status === "done") return false;
    const today = dayFrom(now, 0);
    if (!span) return task.dueDate < today;
    const last = dayFrom(now, Math.ceil(span.hours / 24));
    return span.more ? task.dueDate > last : task.dueDate >= today && task.dueDate <= last;
  }
  if (!span) return false;
  const age = now - Date.parse(key === "updated" ? task.updatedAt : task.createdAt);
  return age >= span.hours * 3_600_000 === span.more;
}

/** Whether the task itself, not its epic, has what a filter's value names. */
export function taskHas(task: TaskSummary, { key, value }: Exclusion, now: number): boolean {
  switch (key) {
    case "status":
      return task.status === value;
    case "label":
      return task.labels.includes(value);
    case "epic":
      return task.id === value || task.parent?.id === value;
    case "project":
      return task.projectId === value;
    case "tier":
      return (task.suggestedModel?.tier ?? "none") === value;
    case "sail":
      return sailChoice(task) === value;
    case "updated":
    case "created":
    case "due":
      return matchesDate(task, key, value, now);
    case "has":
      return value === "pr" ? hasPr(task) : value === "plan" && task.progress.total > 0;
    case "is":
      switch (value) {
        case "attention":
          return task.attention.length > 0;
        case "approval":
          return needsApproval(task);
        case "blocked":
          return task.blocked;
        case "priority":
          return task.priority;
        case "manual":
          return task.manual;
        case "active":
          return task.status === "in_progress";
        case "archived":
          return task.archivedAt !== null;
        default:
          return false;
      }
  }
}

/**
 * The filters that look at a task itself, never at its epic: its status, tier, Sail flag, dates, approval, blocked,
 * priority, manual and plan, and everything left out. (The text, attention, PR and label filters also match a task
 * through its epic.)
 */
export type TaskOwnFilters = Pick<
  FilterState,
  | "statuses"
  | "tiers"
  | "sail"
  | "approval"
  | "blocked"
  | "priority"
  | "manual"
  | "hasPlan"
  | "updated"
  | "created"
  | "due"
  | "excluded"
>;

/** Whether any filter is set that only tasks can pass: an epic has no tier, flag or plan of its own. */
export const hasTaskOnlyFilters = (filters: TaskOwnFilters): boolean =>
  filters.tiers.length > 0 ||
  filters.sail.length > 0 ||
  filters.approval ||
  filters.blocked ||
  filters.priority ||
  filters.manual ||
  filters.hasPlan;

export const hasTaskOwnFilters = (filters: TaskOwnFilters): boolean =>
  hasTaskOnlyFilters(filters) || filters.statuses.length > 0 || filters.excluded.length > 0 || hasDateFilters(filters);

const DATE_KEYS: ReadonlyArray<DateKey> = ["updated", "created", "due"];

const hasDateFilters = (filters: Pick<FilterState, DateKey>): boolean => DATE_KEYS.some((key) => filters[key] !== null);

/** Whether what the filters show changes with time alone. */
export const filtersByDate = (filters: Pick<FilterState, DateKey | "excluded">): boolean =>
  hasDateFilters(filters) || filters.excluded.some(({ key }) => (DATE_KEYS as ReadonlyArray<string>).includes(key));

export function matchesTaskOwnFilters(task: TaskSummary, filters: TaskOwnFilters, now: number): boolean {
  const { statuses, tiers, sail } = filters;
  if (statuses.length > 0 && !statuses.includes(task.status)) return false;
  if (tiers.length > 0 && !tiers.includes(task.suggestedModel?.tier ?? "none")) return false;
  if (sail.length > 0 && !sail.includes(sailChoice(task))) return false;
  if (filters.approval && !needsApproval(task)) return false;
  if (filters.blocked && !task.blocked) return false;
  if (filters.priority && !task.priority) return false;
  if (filters.manual && !task.manual) return false;
  if (filters.hasPlan && task.progress.total === 0) return false;
  if (DATE_KEYS.some((key) => filters[key] !== null && !matchesDate(task, key, filters[key], now))) return false;
  return !isLeftOut(task, filters, now);
}

/** Whether a minus filter leaves the task out. */
export const isLeftOut = (task: TaskSummary, { excluded }: Pick<TaskOwnFilters, "excluded">, now: number): boolean =>
  excluded.some((exclusion) => taskHas(task, exclusion, now));
