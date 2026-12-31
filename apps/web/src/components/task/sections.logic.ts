import {
  checkChoice,
  isMockupLink,
  isUiTask,
  MODEL_TIERS,
  needsApproval,
  planScreenshots,
  taskLabel,
  reviewBadgeLabel,
  type AttentionReason,
  type CheckFields,
  type TaskDetail,
} from "@repo/contracts";
import { topAttention } from "~/components/board/board.logic";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { mayState } from "./automation.logic";
import { dueDateLabel } from "./dueDate.logic";
import { isSessionLink } from "./links.logic";
import { usageSummary } from "./usage.logic";

/** Where the task's details show: the docked side panel, or the task window over the board. */
export type TaskPanelLayout = "panel" | "window";

/** The sections of the task's page, in default order. Where each sits is in pageLayout.logic. */
export const SECTION_IDS = [
  "description",
  "plan",
  "review",
  "screenshots",
  "sessions",
  "links",
  "relations",
  "properties",
  "sail",
  "usage",
  "logbook",
] as const;

export type SectionId = (typeof SECTION_IDS)[number];

export const SECTION_TITLES: Record<SectionId, string> = {
  description: "Description",
  screenshots: "Screenshots",
  sessions: "Sessions",
  usage: "Usage",
  links: "Links",
  relations: "Relations",
  review: "Reviews",
  sail: "Sail",
  plan: "Plan",
  properties: "Properties",
  logbook: "Logbook",
};

/**
 * Which column of the task window something sits in, from about 56rem wide. Narrower, and in the docked panel, the page
 * is one column.
 */
export type SectionColumn = "main" | "rail";

export const SECTION_COLUMN_TITLES: Record<SectionColumn, string> = { main: "Main column", rail: "Side column" };

export type SectionTask = Pick<
  TaskDetail,
  | "kind"
  | "labels"
  | "suggestedModel"
  | "dueDate"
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
> &
  CheckFields;

/** What the Links section lists: not the sessions, which have their own, nor the pull requests, which are in Now. */
const isOtherLink = (link: TaskDetail["links"][number]) => !isSessionLink(link) && link.kind !== "pr";

const hasText = (value: string | null) => !!value?.trim();

/** What the task's Sail runs add to its sections: those that are reviews are in Reviews, the others in Sail. */
export interface SectionRuns {
  /** It has runs that the Sail section lists. */
  others: boolean;
  /** It has runs that reviewed its pull requests. */
  reviews: boolean;
  /** The run behind its Sail flag is one of those reviews. */
  reviewFlagged: boolean;
  /** They haven't loaded, so there may be some. */
  unknown?: boolean;
}

export const NO_RUNS: SectionRuns = { others: false, reviews: false, reviewFlagged: false };

/**
 * Whether a section has a place on this task's page at all, whatever the user's layout says. An epic has no plan
 * and no local review (its tasks have). An epic or a task for a person has no Sail flags, so its Sail section is
 * only the runs on it; a closed task or one for a person gets no new local round, so its Reviews are only the past
 * ones, and an epic's only those of its own pull request. With none of those there is nothing to show. Screenshots shows once there are some; before that only on a
 * ui task in Review, which should have come with them.
 */
export function sectionApplies(
  id: SectionId,
  task: Pick<SectionTask, "kind" | "manual" | "resolution" | "reviews" | "labels" | "status" | "phases">,
  runs: SectionRuns,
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
      return (
        (task.kind !== "epic" && task.resolution === null && !task.manual) || task.reviews.length > 0 || runs.reviews
      );
    case "sail":
      return (task.kind !== "epic" && !task.manual) || runs.others;
    default:
      return true;
  }
}

/** Whether a section has nothing in it for this task. Settings are always something. */
export function sectionIsEmpty(id: SectionId, task: SectionTask, runs: SectionRuns): boolean {
  switch (id) {
    case "description":
      return !hasText(task.description) && !hasText(task.planContext);
    case "plan":
      return task.progress.total === 0;
    case "review":
      return task.reviews.length === 0 && !runs.reviews;
    case "screenshots":
      return planScreenshots(task.phases).length === 0;
    case "sessions":
      return !task.links.some(isSessionLink);
    case "links":
      return !task.links.some(isOtherLink);
    case "relations":
      return task.blockedBy.length === 0 && task.blocks.length === 0;
    case "usage":
      return task.usage === null;
    case "logbook":
      return task.events.length === 0;
    case "properties":
    case "sail":
      return false;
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

/** What the side nav lists, in order: Top, then the sections shown, the main column's first when there are two. */
export function navEntries(
  task: SectionTask,
  blocks: ReadonlyArray<{ column: SectionColumn; sections: ReadonlyArray<SectionId> }>,
  twoColumns: boolean,
  runs: SectionRuns,
): NavEntry[] {
  const entries = blocks.flatMap(({ column, sections }) =>
    sections.map((id) => ({
      id,
      title: SECTION_TITLES[id],
      column: twoColumns ? column : ("main" as const),
      attention: sectionAttention(id, task, runs),
      empty: sectionIsEmpty(id, task, runs),
    })),
  );
  return [
    { id: NAV_TOP, title: "Top", column: "main", attention: null, empty: false },
    ...entries.filter((entry) => entry.column === "main"),
    ...entries.filter((entry) => entry.column === "rail"),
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

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** First line of markdown as plain-ish text, for a one-line preview. */
export function firstLine(markdown: string | null): string | null {
  for (const raw of markdown?.split("\n") ?? []) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX~!-]\]\s+)?|\d+[.)]\s+)/, "")
      .replace(/[*_`]/g, "")
      .trim();
    // An alert's first line only says what kind it is.
    if (line && !line.startsWith("[!")) return line;
  }
  return null;
}

/** Chips a folded Sessions row shows before counting the rest as "+N". */
export const SESSION_CHIP_LIMIT = 4;

/**
 * What Sail may do with the task, as the collapsed Sail section says it: "May start", or "Not automated", then when it
 * checks with the user where that isn't the usual ("Never checks with you", "Mockup first"), and how many of its runs the task picks its own model for, after "Needs approval" while that holds it. Auto-review is for Reviews to say.
 */
function sailSummary(
  task: Pick<SectionTask, "kind" | "sail" | "operationModels" | "manual" | "gate"> & CheckFields,
): string {
  // An epic has no flags: its section is only the runs.
  if (task.kind === "epic") return "Runs on this epic";
  // A manual task has no Sail, review or merge settings that apply to it: the section is only the runs.
  if (task.manual) return "Runs on this task";
  const check = checkChoice(task);
  const models = Object.keys(task.operationModels ?? {}).length;
  const parts = [
    needsApproval(task) ? "Needs approval" : null,
    task.sail === true ? "May start" : check === "never" ? null : "Not automated",
    check === "never" ? "Never checks with you" : check === "mockup_first" ? "Mockup first" : null,
    models ? `${plural(models, "model")} set` : null,
  ];
  return parts.filter((part) => part !== null).join(" · ");
}

/** What is set on the task itself, the model first: "Deep model · due 12 Jan · priority". */
function propertiesSummary(task: Pick<SectionTask, "suggestedModel" | "dueDate" | "priority" | "manual">): string {
  const tier = MODEL_TIERS.find((t) => t.value === task.suggestedModel?.tier);
  return [
    tier ? `${tier.label} model` : "No model suggested",
    task.dueDate ? `due ${dueDateLabel(task.dueDate)}` : null,
    task.priority ? "priority" : null,
    task.manual ? "for a person" : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** The task's own reviewer model, as the collapsed Reviews section names it; null when it inherits. */
function reviewerLabel(model: SectionTask["reviewModel"]): string | null {
  if (model === null || model === "inherit") return null;
  return `Reviewer ${"tier" in model ? model.tier : "profile" in model ? model.profile : model.model}`;
}

/**
 * The collapsed Reviews section, when it has no line of its own (`ReviewSection`, which knows the pull request's reviews too): the latest
 * local round, else whether one opens by itself (a task that sets nothing
 * follows the board's Auto-review), then the task's own reviewer. Closed and manual tasks get no new rounds.
 */
function reviewSummary(task: SectionTask, globalReview: boolean, runs: SectionRuns): string {
  const settable = task.resolution === null && !task.manual;
  let state: string;
  if (!task.review) {
    state = [
      runs.unknown ? null : "Not reviewed yet",
      settable ? `Auto-review ${mayState(task, globalReview).review ? "on" : "off"}` : null,
    ]
      .filter((part) => part !== null)
      .join(" · ");
  } else if (task.review.state === "pending" || task.review.state === "running") {
    state = reviewBadgeLabel(task.review);
  } else {
    const open = task.reviews.flatMap((r) => r.findings).filter((f) => f.status === "open").length;
    state = open ? plural(open, "open finding") : reviewBadgeLabel(task.review);
  }
  const reviewer = settable ? reviewerLabel(task.reviewModel) : null;
  return reviewer ? `${state} · ${reviewer}` : state;
}

/** What the pull request's own row in Now says. */
export const PR_ATTENTION: ReadonlyArray<AttentionReason["kind"]> = [
  "pr_checks_failing",
  "pr_changes_requested",
  "pr_conflict",
];

/**
 * Which attention reasons live in which section. A pull request's are in none, as it is in Now, and neither are
 * import_failed and agent_request, which have a place of their own at the top.
 */
export const SECTION_ATTENTION: Partial<Record<SectionId, ReadonlyArray<AttentionReason["kind"]>>> = {
  sail: ["sail"],
  sessions: ["session_needs_input", "session_failed"],
  plan: ["blocked_step"],
  review: ["review_stalled", "review_stuck", "review_failed", "review_unattended"],
};

/**
 * The reason a section's header shows, errors before warnings; null when the task has none for it. Sail's flag goes with
 * the run behind it, which is in Reviews when it is a review.
 */
export function sectionAttention(
  id: SectionId,
  task: Pick<SectionTask, "attention">,
  { reviewFlagged }: Pick<SectionRuns, "reviewFlagged">,
): AttentionReason | null {
  const sailIn: SectionId = reviewFlagged ? "review" : "sail";
  return topAttention(
    task.attention.filter((a) => (a.kind === "sail" ? id === sailIn : SECTION_ATTENTION[id]?.includes(a.kind))),
  );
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
  runs: SectionRuns = NO_RUNS,
): string {
  switch (id) {
    case "screenshots": {
      const count = planScreenshots(task.phases).length;
      return count === 0 ? NO_SCREENSHOTS : String(count);
    }
    case "sessions": {
      const count = task.links.filter(isSessionLink).length;
      if (count === 0) return "None";
      const problem = sectionAttention("sessions", task, runs);
      return problem ? `${count} · ${problem.message}` : String(count);
    }
    case "usage":
      return usageSummary(task.usage);
    case "links": {
      const count = task.links.filter(isOtherLink).length;
      const mockups = task.links.filter(isMockupLink).length;
      // Named while the section is folded, as a mockup is what the user comes to the links for.
      if (mockups > 0) return `${count} · ${mockups === 1 ? "mockup" : "mockups"}`;
      return count === 0 ? "None" : String(count);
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
      return reviewSummary(task, globalReview, runs);
    case "sail":
      return sectionAttention("sail", task, runs)?.message ?? sailSummary(task);
    case "plan": {
      const { done, total } = task.progress;
      if (total === 0) return "No plan yet";
      const step = task.currentStep;
      return step ? `${done}/${total} · ${step.index} ${step.title}` : `${done}/${total}`;
    }
    case "properties":
      return propertiesSummary(task);
    case "description":
      return firstLine(task.description) ?? firstLine(task.planContext) ?? "Empty";
    case "logbook": {
      const last = task.events.at(-1);
      if (!last) return "No entries yet";
      const elapsed = formatElapsedDurationLabel(last.at, nowMs);
      return `${task.events.length} · last ${elapsed === "just now" ? elapsed : `${elapsed} ago`}`;
    }
  }
}
