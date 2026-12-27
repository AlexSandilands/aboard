import {
  isUiTask,
  needsApproval,
  planScreenshots,
  taskLabel,
  reviewBadgeLabel,
  type AttentionReason,
  type TaskDetail,
  type TaskRelation,
} from "@repo/contracts";
import { topAttention } from "~/components/board/board.logic";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { mayState } from "./automation.logic";
import { isSessionLink, type PlainLink } from "./links.logic";
import { usageSummary } from "./usage.logic";

type PrLink = Extract<PlainLink, { kind: "pr" }>;

/** Where the task's details show: the docked side panel, or the task window over the board. */
export type TaskPanelLayout = "panel" | "window";

/** Detail-panel sections the user can collapse, reorder and hide, in default order. */
export const SECTION_IDS = [
  "labels",
  "screenshots",
  "sessions",
  "links",
  "review",
  "sail",
  "plan",
  "details",
  "usage",
  "relations",
  "logbook",
] as const;

export type SectionId = (typeof SECTION_IDS)[number];

/**
 * The default order before #3 changed it. Layouts saved by then without an order of their own are pinned to this one
 * (see migrateTaskPanelPrefs), so only a first-time install gets the new default.
 */
export const LEGACY_SECTION_ORDER: SectionId[] = [
  "labels",
  "sessions",
  "usage",
  "links",
  "relations",
  "sail",
  "review",
  "plan",
  "details",
  "logbook",
];

export const SECTION_TITLES: Record<SectionId, string> = {
  labels: "Labels",
  screenshots: "Screenshots",
  sessions: "Sessions",
  usage: "Usage",
  links: "Links",
  relations: "Relations",
  review: "Local review",
  sail: "Sail",
  plan: "Plan",
  details: "Details",
  logbook: "Logbook",
};

/**
 * Which column of the task window a section sits in, from about 56rem wide: by default the task's story (Screenshots,
 * Plan, Details, Logbook) in the main column, its properties in the rail beside it. The user can move any section to the
 * other column (SectionLayout.columns); the saved order, hidden and collapsed choices apply within each column.
 * Narrower, and in the docked panel, the sections are one column in saved order.
 */
export type SectionColumn = "main" | "rail";

const isSectionColumn = (value: unknown): value is SectionColumn => value === "main" || value === "rail";

export const SECTION_COLUMNS: Record<SectionId, SectionColumn> = {
  labels: "rail",
  screenshots: "main",
  sessions: "rail",
  usage: "rail",
  links: "rail",
  relations: "rail",
  sail: "rail",
  review: "rail",
  plan: "main",
  details: "main",
  logbook: "main",
};

export const SECTION_COLUMN_TITLES: Record<SectionColumn, string> = { main: "Main column", rail: "Side column" };

export interface SectionLayout {
  order: SectionId[];
  hidden: SectionId[];
  /** Explicit choices only; a missing id follows collapsedByDefault. */
  collapsed: Partial<Record<SectionId, boolean>>;
  /** The task window column of each section the user moved; a missing id sits in its SECTION_COLUMNS default. */
  columns: Partial<Record<SectionId, SectionColumn>>;
}

/** The column a section sits in: the user's choice, else its default. */
export function sectionColumn(columns: SectionLayout["columns"], id: SectionId): SectionColumn {
  return columns[id] ?? SECTION_COLUMNS[id];
}

/** The sections of `ids` in a column, in their order; every section without a column. */
export function sectionsInColumn(
  ids: ReadonlyArray<SectionId>,
  column: SectionColumn | undefined,
  columns: SectionLayout["columns"] = {},
): SectionId[] {
  return column ? ids.filter((id) => sectionColumn(columns, id) === column) : [...ids];
}

/**
 * Sections added after others existed sit beside one of those in a saved order, not at the end: before the one they
 * were split from, or after the one they follow by default.
 */
const SECTION_ANCHORS: Partial<Record<SectionId, { before: SectionId } | { after: SectionId }>> = {
  screenshots: { after: "labels" },
  sessions: { before: "links" },
  usage: { before: "links" },
};

export const isSectionId = (value: unknown): value is SectionId => SECTION_IDS.includes(value as SectionId);

/**
 * Re-validates stored values: unknown ids and duplicates are dropped, sections added since are appended (or placed
 * by SECTION_ANCHORS). Sessions used to be part of Links, so a layout saved before it existed hides and collapses it
 * with Links.
 */
export function normalizeSectionLayout(stored: {
  order?: unknown;
  hidden?: unknown;
  collapsed?: unknown;
  columns?: unknown;
}): SectionLayout {
  const known = (value: unknown) => (Array.isArray(value) ? [...new Set(value.filter(isSectionId))] : []);
  const order = known(stored.order);
  const hidden = known(stored.hidden);
  const beforeSessions = order.length > 0 && !order.includes("sessions");
  if (beforeSessions && hidden.includes("links")) hidden.push("sessions");
  const hadOrder = order.length > 0;
  for (const id of SECTION_IDS.filter((section) => !order.includes(section))) {
    // Anchors only place a section into an order the user saved; with none, the default order stands.
    const anchor = hadOrder ? SECTION_ANCHORS[id] : undefined;
    const at = anchor ? order.indexOf("before" in anchor ? anchor.before : anchor.after) : -1;
    if (at >= 0) order.splice(anchor && "after" in anchor ? at + 1 : at, 0, id);
    else order.push(id);
  }
  const collapsed: SectionLayout["collapsed"] = {};
  if (stored.collapsed && typeof stored.collapsed === "object") {
    for (const [id, value] of Object.entries(stored.collapsed)) {
      if (isSectionId(id) && typeof value === "boolean") collapsed[id] = value;
    }
  }
  if (beforeSessions && typeof collapsed.links === "boolean" && collapsed.sessions === undefined) {
    collapsed.sessions = collapsed.links;
  }
  const columns: SectionLayout["columns"] = {};
  if (stored.columns && typeof stored.columns === "object") {
    for (const [id, value] of Object.entries(stored.columns)) {
      // A choice that matches the default is dropped, so a later change to the default still reaches it.
      if (isSectionId(id) && isSectionColumn(value) && value !== SECTION_COLUMNS[id]) columns[id] = value;
    }
  }
  return {
    order,
    hidden: SECTION_IDS.filter((id) => hidden.includes(id)),
    collapsed,
    columns,
  };
}

/** Moves `id` to where `overId` sits, as a sortable list drop does. */
export function moveSection(order: ReadonlyArray<SectionId>, id: SectionId, overId: SectionId): SectionId[] {
  const from = order.indexOf(id);
  const to = order.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/**
 * Whether the task window splits into two columns: only when each has a section to show (not hidden, not left out for
 * this task). Otherwise one column, rather than an empty strip beside the other.
 */
export function splitsIntoColumns(
  layout: Pick<SectionLayout, "order" | "hidden" | "columns">,
  exclude: ReadonlyArray<SectionId> = [],
): boolean {
  const showsIn = (column: SectionColumn) =>
    sectionsInColumn(layout.order, column, layout.columns).some(
      (id) => !layout.hidden.includes(id) && !exclude.includes(id),
    );
  return showsIn("main") && showsIn("rail");
}

/**
 * Puts `id` in `column`: where `overId` sits when given (a drop on a row of that column), else after the column's last
 * section (or where it is, when the column is empty). Only choices that differ from the default are kept.
 */
export function moveSectionToColumn(
  layout: Pick<SectionLayout, "order" | "columns">,
  id: SectionId,
  column: SectionColumn,
  overId?: SectionId,
): Pick<SectionLayout, "order" | "columns"> {
  const columns = { ...layout.columns };
  if (column === SECTION_COLUMNS[id]) delete columns[id];
  else columns[id] = column;
  const order = layout.order.filter((section) => section !== id);
  const at = overId && overId !== id ? order.indexOf(overId) : -1;
  if (at >= 0) {
    order.splice(at, 0, id);
  } else {
    const last = sectionsInColumn(order, column, columns).at(-1);
    if (last) order.splice(order.indexOf(last) + 1, 0, id);
    else order.splice(Math.max(0, layout.order.indexOf(id)), 0, id);
  }
  return { order, columns };
}

export type SectionTask = Pick<
  TaskDetail,
  | "kind"
  | "labels"
  | "links"
  | "usage"
  | "blockedBy"
  | "blocks"
  | "attention"
  | "review"
  | "reviews"
  | "sail"
  | "autoReview"
  | "reviewModel"
  | "operationModels"
  | "autoMerge"
  | "priority"
  | "manual"
  | "gate"
  | "resolution"
  | "progress"
  | "status"
  | "phases"
  | "currentStep"
  | "description"
  | "planContext"
  | "events"
>;

const hasText = (value: string | null) => !!value?.trim();

/**
 * Sections start collapsed when there's nothing in them for this task, so the panel opens on what
 * matters. The Logbook is a log rather than a summary, so it always starts collapsed. Labels and Plan
 * stay open: Labels is one row either way and an empty Plan is the prompt to write one.
 */
export function collapsedByDefault(id: SectionId, task: SectionTask): boolean {
  switch (id) {
    case "labels":
    case "plan":
      return false;
    case "screenshots":
      return planScreenshots(task.phases).length === 0;
    case "sessions":
      return !task.links.some(isSessionLink);
    case "usage":
      return task.usage === null;
    case "links":
      return task.links.every(isSessionLink);
    case "relations":
      return task.blockedBy.length === 0 && task.blocks.length === 0;
    // The settings are the section's content, so it stays open: they're what you came to change.
    // An epic or a task for a person has no settings of its own here, only the runs on it: open it when one needs a look.
    case "sail":
      return task.kind === "epic" || task.manual ? !task.attention.some((a) => a.kind === "sail") : false;
    case "review":
      return task.reviews.length === 0;
    case "details":
      return !hasText(task.description) && !hasText(task.planContext);
    case "logbook":
      return true;
  }
}

/**
 * Whether a section has a place in this task's details at all, whatever the user's layout says. An epic has no plan
 * and isn't reviewed itself (its tasks are). An epic or a task for a person has no Sail flags, so its Sail section is
 * only the runs on it; a closed task or one for a person gets no new review round, so its Local review is only the
 * past ones. With none of those there is nothing to show. Screenshots shows once there are some; before that only on a
 * ui task in Review, which should have come with them.
 */
export function sectionApplies(
  id: SectionId,
  task: Pick<SectionTask, "kind" | "manual" | "resolution" | "reviews" | "labels" | "status" | "phases">,
  { hasSailRuns }: { hasSailRuns: boolean },
): boolean {
  switch (id) {
    case "screenshots":
      return (
        planScreenshots(task.phases).length > 0 ||
        (task.kind !== "epic" && !task.manual && task.status === "review" && isUiTask(task))
      );
    case "plan":
      return task.kind !== "epic";
    case "review":
      return task.kind !== "epic" && ((task.resolution === null && !task.manual) || task.reviews.length > 0);
    case "sail":
      return (task.kind !== "epic" && !task.manual) || hasSailRuns;
    default:
      return true;
  }
}

/** Whether a section has nothing in it for this task. Sail's settings are always something. */
export function sectionIsEmpty(id: SectionId, task: SectionTask): boolean {
  switch (id) {
    case "labels":
      return task.labels.length === 0;
    case "plan":
      return task.progress.total === 0;
    case "sail":
      return false;
    case "logbook":
      return task.events.length === 0;
    default:
      return collapsedByDefault(id, task);
  }
}

/** The side nav's entry for the start of the task's details, above the sections. */
export const NAV_TOP = "top";
/** Marks an entry's place in the scroll areas, with its NavId. */
export const NAV_ATTRIBUTE = "data-task-nav";
export type NavId = SectionId | typeof NAV_TOP;

export interface NavEntry {
  id: NavId;
  title: string;
  /** The column of the task window it scrolls; always main when the sections are one column. */
  column: SectionColumn;
  attention: AttentionReason | null;
  empty: boolean;
}

/**
 * What the side nav lists, in order: Top, then the sections shown for this task as they are laid out, the main
 * column's before the side column's when there are two.
 */
export function navEntries(
  task: SectionTask,
  layout: Pick<SectionLayout, "order" | "hidden" | "columns">,
  { exclude, twoColumns }: { exclude: ReadonlyArray<SectionId>; twoColumns: boolean },
): NavEntry[] {
  const shown = layout.order.filter((id) => !layout.hidden.includes(id) && !exclude.includes(id));
  const entries = (ids: ReadonlyArray<SectionId>, column: SectionColumn): NavEntry[] =>
    ids.map((id) => ({
      id,
      title: SECTION_TITLES[id],
      column,
      attention: sectionAttention(id, task),
      empty: sectionIsEmpty(id, task),
    }));
  return [
    { id: NAV_TOP, title: "Top", column: "main", attention: null, empty: false },
    ...(twoColumns
      ? (["main", "rail"] as const).flatMap((column) =>
          entries(sectionsInColumn(shown, column, layout.columns), column),
        )
      : entries(shown, "main")),
  ];
}

/** Where each column is being read (by scroll-spy or a jump), and which column was scrolled last. */
export interface NavPosition {
  main: string | null;
  rail: string | null;
  column: SectionColumn;
}

/** `column` is now at `id`. Content that merely changed size moves its column's place, not which column is current. */
export function movePosition(
  position: NavPosition,
  column: SectionColumn,
  id: string | null,
  scrolled: boolean,
): NavPosition {
  const current = scrolled ? column : position.column;
  if (position[column] === id && position.column === current) return position;
  return { ...position, [column]: id, column: current };
}

/** The one entry the side nav marks. */
export function currentNavId(position: NavPosition, twoColumns: boolean): string | null {
  return (twoColumns && position.column === "rail" ? position.rail : null) ?? position.main;
}

/** Records a collapse choice; choosing the section's default clears it so the smart default applies again. */
export function withCollapseChoice(
  collapsed: SectionLayout["collapsed"],
  id: SectionId,
  value: boolean,
  byDefault: boolean,
): SectionLayout["collapsed"] {
  const next = { ...collapsed };
  if (value === byDefault) delete next[id];
  else next[id] = value;
  return next;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** First line of markdown as plain-ish text, for a one-line preview. */
export function firstLine(markdown: string | null): string | null {
  for (const raw of markdown?.split("\n") ?? []) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX~!-]\]\s+)?|\d+[.)]\s+)/, "")
      .replace(/[*_`]/g, "")
      .trim();
    if (line) return line;
  }
  return null;
}

/** Chips a rich summary shows before folding the rest into "+N". */
export const SUMMARY_CHIP_LIMIT = { labels: 3, sessions: 4, links: 3, relations: 3 } as const;

/** The first `max` items and how many were left out, for a "+N" chip. */
export function limitItems<T>(items: ReadonlyArray<T>, max: number): { shown: T[]; hidden: number } {
  return { shown: items.slice(0, max), hidden: Math.max(0, items.length - max) };
}

/** The PRs a collapsed Links header shows, and how many links (more PRs or any other kind) it leaves out. */
export function linkSummaryChips(links: ReadonlyArray<PlainLink>): { prs: PrLink[]; rest: number } {
  const { shown } = limitItems(
    links.filter((link): link is PrLink => link.kind === "pr"),
    SUMMARY_CHIP_LIMIT.links,
  );
  return { prs: shown, rest: links.length - shown.length };
}

export interface RelationChip {
  id: string;
  number: number;
  title: string;
  /** blocking: an open blocker. done: a blocker that is Done. neutral: a task this one holds up. */
  tone: "blocking" | "done" | "neutral";
}

export interface RelationChipGroup {
  kind: "blockedBy" | "blocks";
  label: string;
  chips: RelationChip[];
}

/** Collapsed Relations header: open blockers first (they are why the task can't start), then what it holds up. */
export function relationChipGroups(task: Pick<SectionTask, "blockedBy" | "blocks">): RelationChipGroup[] {
  const chip = (r: TaskRelation, tone: RelationChip["tone"]): RelationChip => ({
    id: r.id,
    number: r.number,
    title: r.title,
    tone,
  });
  const blockedBy = task.blockedBy
    .map((r) => chip(r, r.status === "done" ? "done" : "blocking"))
    .toSorted((a, b) => Number(b.tone === "blocking") - Number(a.tone === "blocking"));
  return [
    { kind: "blockedBy" as const, label: "blocked by", chips: blockedBy },
    { kind: "blocks" as const, label: "blocks", chips: task.blocks.map((r) => chip(r, "neutral")) },
  ].filter((group) => group.chips.length > 0);
}

/**
 * What Sail may do with the task, as the collapsed Sail section says it: "May start, merge", or "Not
 * automated", then how many of its runs the task picks its own model for, after "Needs approval" while that holds it. Auto-review is Local review's to say.
 */
function sailSummary(
  task: Pick<SectionTask, "kind" | "sail" | "autoMerge" | "operationModels" | "manual" | "gate">,
): string {
  // An epic has no flags: its section is only the runs.
  if (task.kind === "epic") return "Runs on this epic";
  // A manual task has no Sail, review or merge settings that apply to it: the section is only the runs.
  if (task.manual) return "Runs on this task";
  const may = [task.sail === true ? "start" : null, task.autoMerge === true ? "merge" : null].filter(
    (part) => part !== null,
  );
  const models = Object.keys(task.operationModels ?? {}).length;
  const parts = [
    needsApproval(task) ? "Needs approval" : null,
    may.length ? `May ${may.join(", ")}` : "Not automated",
    models ? `${plural(models, "model")} set` : null,
  ];
  return parts.filter((part) => part !== null).join(" · ");
}

/** The task's own reviewer model, as the collapsed Local review section names it; null when it inherits. */
function reviewerLabel(model: SectionTask["reviewModel"]): string | null {
  if (model === null || model === "inherit") return null;
  return `Reviewer ${"tier" in model ? model.tier : "profile" in model ? model.profile : model.model}`;
}

/**
 * The collapsed Local review section: the latest round, else whether one opens by itself (a task that sets nothing
 * follows the board's Auto-review), then the task's own reviewer. Closed and manual tasks get no new rounds.
 */
function reviewSummary(task: SectionTask, globalReview: boolean): string {
  const settable = task.resolution === null && !task.manual;
  let state: string;
  if (!task.review) {
    state = settable
      ? `Not reviewed yet · Auto-review ${mayState(task, globalReview).review ? "on" : "off"}`
      : "Not reviewed yet";
  } else if (task.review.state === "pending" || task.review.state === "running") {
    state = reviewBadgeLabel(task.review);
  } else {
    const open = task.reviews.flatMap((r) => r.findings).filter((f) => f.status === "open").length;
    state = open ? plural(open, "open finding") : reviewBadgeLabel(task.review);
  }
  const reviewer = settable ? reviewerLabel(task.reviewModel) : null;
  return reviewer ? `${state} · ${reviewer}` : state;
}

/**
 * Which attention reasons live in which section. import_failed and agent_request are in none: they have their own
 * callouts at the top of the panel.
 */
export const SECTION_ATTENTION: Partial<Record<SectionId, ReadonlyArray<AttentionReason["kind"]>>> = {
  sail: ["sail"],
  sessions: ["session_needs_input", "session_failed"],
  links: ["pr_checks_failing", "pr_changes_requested", "pr_conflict"],
  plan: ["blocked_step"],
  review: ["review_stalled", "review_stuck", "review_failed", "review_unattended"],
};

/** The reason a section's header shows, errors before warnings; null when the task has none for it. */
export function sectionAttention(id: SectionId, task: Pick<SectionTask, "attention">): AttentionReason | null {
  const kinds = SECTION_ATTENTION[id];
  return kinds ? topAttention(task.attention.filter((a) => kinds.includes(a.kind))) : null;
}

/** What the Screenshots section says on a ui task in Review that has none. */
export const NO_SCREENSHOTS = "No screenshots attached";

/** The one-line summary a collapsed section header shows in place of its content. */
export function summarizeSection(
  id: SectionId,
  task: SectionTask,
  nowMs: number = Date.now(),
  /** The board's Auto-review setting, which a task that sets nothing follows. */
  globalReview: boolean = false,
): string {
  switch (id) {
    case "labels":
      return task.labels.length ? task.labels.join(", ") : "None";
    case "screenshots": {
      const count = planScreenshots(task.phases).length;
      return count === 0 ? NO_SCREENSHOTS : String(count);
    }
    case "sessions": {
      const count = task.links.filter(isSessionLink).length;
      if (count === 0) return "None";
      const problem = sectionAttention("sessions", task);
      return problem ? `${count} · ${problem.message}` : String(count);
    }
    case "usage":
      return usageSummary(task.usage);
    case "links": {
      const count = task.links.filter((link) => !isSessionLink(link)).length;
      if (count === 0) return "None";
      const problem = sectionAttention("links", task);
      return problem ? `${count} · ${problem.message}` : String(count);
    }
    case "relations": {
      const open = task.blockedBy.filter((b) => b.status !== "done");
      const parts = [
        open.length ? `blocked by ${open.map((b) => taskLabel(b)).join(", ")}` : null,
        task.blocks.length ? `blocks ${task.blocks.map((b) => taskLabel(b)).join(", ")}` : null,
      ].filter((part) => part !== null);
      return parts.length ? parts.join(" · ") : task.blockedBy.length ? "Unblocked" : "None";
    }
    case "review":
      return reviewSummary(task, globalReview);
    case "sail":
      return sectionAttention("sail", task)?.message ?? sailSummary(task);
    case "plan": {
      const { done, total } = task.progress;
      if (total === 0) return "No plan yet";
      const step = task.currentStep;
      return step ? `${done}/${total} · ${step.index} ${step.title}` : `${done}/${total}`;
    }
    case "details":
      return firstLine(task.description) ?? firstLine(task.planContext) ?? "Empty";
    case "logbook": {
      const last = task.events.at(-1);
      if (!last) return "No entries yet";
      const elapsed = formatElapsedDurationLabel(last.at, nowMs);
      return `${task.events.length} · last ${elapsed === "just now" ? elapsed : `${elapsed} ago`}`;
    }
  }
}
