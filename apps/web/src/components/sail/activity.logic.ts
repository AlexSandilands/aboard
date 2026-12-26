import {
  CUSTOM_AUTOMATION_PREFIX,
  SAIL_AUTO_ARCHIVE,
  SAIL_FIX_PRS,
  SAIL_IMPROVE,
  SAIL_MERGE_EPIC_PRS,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  SAIL_START_PLANNED,
  SAIL_TASK_SESSIONS,
  automationTitleOf,
  taskLabel,
  type SailActiveRun,
  type SailAutomation,
  type TaskSummary,
} from "@repo/contracts";
import { formatCountdown } from "./orchestrate.logic";

// What Sail is doing right now, in words: the lane pill, the tooltips, the card badge and the popover's list.

/** What the wording needs of a run's task. */
export type ActivityTask = Pick<TaskSummary, "id" | "number" | "numberPrefix" | "title" | "status" | "kind">;

type Catalogue = ReadonlyArray<Pick<SailAutomation, "key" | "title">>;

/**
 * The kinds of work, in the order the pill picks its main one. Short work comes first, so an agent run that lasts
 * hours doesn't hide it, and the order is fixed so the text doesn't jump with every new run.
 */
const KIND_ORDER = [
  "merge",
  "epicPr",
  "start",
  "session",
  "fix",
  "review",
  "work",
  "custom",
  "orchestrate",
  "check",
  "archive",
  "dream",
  "other",
] as const;
type ActivityKind = (typeof KIND_ORDER)[number];

/** One kind of work going on, with its runs. */
export interface SailActivity {
  /** "Reviewing #339's PR", or "Reviewing 2 PRs". */
  text: string;
  runs: SailActiveRun[];
}

function kindOf(run: SailActiveRun, task: ActivityTask | undefined): ActivityKind {
  if (run.checksOnly) return "check";
  switch (run.automation) {
    case SAIL_START_PLANNED:
      // A headless run lasts until its agent ends, long after the task was started.
      return run.status === "running" && task && task.status !== "planned" ? "work" : "start";
    case SAIL_TASK_SESSIONS:
      // The runner is known once the session is up, and a headless one is the session's whole work.
      return run.status === "running" && run.runner === "headless" ? "work" : "session";
    case SAIL_REVIEW_PRS:
      return "review";
    case SAIL_FIX_PRS:
      return "fix";
    case SAIL_MERGE_EPIC_PRS:
      // On an epic itself the run opens the epic's own pull request or updates it; it never merges it.
      return task?.kind === "epic" ? "epicPr" : "merge";
    case SAIL_ORCHESTRATE:
      return "orchestrate";
    case SAIL_AUTO_ARCHIVE:
      return "archive";
    case SAIL_IMPROVE:
      return "dream";
    default:
      return run.automation.startsWith(CUSTOM_AUTOMATION_PREFIX) ? "custom" : "other";
  }
}

/** What tells two pieces of work of one kind apart: the task, or the PR its summary names when it has none. */
function subjectOf(run: SailActiveRun, kind: ActivityKind): string {
  if (kind === "custom" || kind === "other") return run.automation;
  return run.taskId ?? /\S+#\d+/.exec(run.summary)?.[0] ?? run.id;
}

/** "Running Flaky test report"; a custom automation that isn't in the catalogue has no name to give. */
function runningText(automation: string, catalogue: Catalogue): string {
  const unnamed =
    automation.startsWith(CUSTOM_AUTOMATION_PREFIX) && !catalogue.some((entry) => entry.key === automation);
  return `Running ${unnamed ? "a custom automation" : automationTitleOf(catalogue, automation)}`;
}

/** `task` is the one piece of work's task; undefined when it has none or the board doesn't show it. */
function textOf(
  kind: ActivityKind,
  count: number,
  task: ActivityTask | undefined,
  automation: string,
  catalogue: Catalogue,
): string {
  const one = count === 1;
  const label = task ? taskLabel(task) : "a task";
  const pr = one ? (task ? `${label}'s PR` : "a PR") : `${count} PRs`;
  const tasks = one ? label : `${count} tasks`;
  switch (kind) {
    case "merge":
      return `Merging ${pr}`;
    case "epicPr":
      return one ? `Updating epic ${pr}` : `Updating ${count} epics' PRs`;
    case "start":
      return `Starting ${tasks}`;
    case "session":
      return one ? `Starting a session on ${label}` : `Starting ${count} sessions`;
    case "fix":
      return `Fixing ${pr}`;
    case "review":
      return `Reviewing ${pr}`;
    case "work":
      return `Working on ${tasks}`;
    case "check":
      // One with no task read a project's PRs.
      return one && !task ? "Checking PRs" : `Checking ${pr}`;
    case "archive":
      return `Archiving ${tasks}`;
    case "orchestrate":
      return "Looking over tasks";
    case "dream":
      return "Dreaming";
    case "custom":
      return one ? runningText(automation, catalogue) : `Running ${count} automations`;
    case "other":
      return runningText(automation, catalogue);
  }
}

/**
 * The runs in flight as activities, the main one first: one run names its task, several of a kind are counted. Runs
 * on one task's PR (several reviewers) count as one PR. `tasks` holds the runs' tasks; one the board doesn't show
 * (archived, say) may be missing.
 */
export function sailActivities(
  runs: readonly SailActiveRun[],
  tasks: readonly ActivityTask[],
  catalogue: Catalogue,
): SailActivity[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const taskOf = (run: SailActiveRun) => (run.taskId ? byId.get(run.taskId) : undefined);
  const groups = new Map<string, { kind: ActivityKind; runs: SailActiveRun[] }>();
  for (const run of runs) {
    const kind = kindOf(run, taskOf(run));
    // Automations with no wording of their own are only ever named, so each is an activity.
    const key = kind === "other" ? `other:${run.automation}` : kind;
    const group = groups.get(key);
    if (group) group.runs.push(run);
    else groups.set(key, { kind, runs: [run] });
  }
  return [...groups.values()]
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
    .map((group) => ({
      text: textOf(
        group.kind,
        new Set(group.runs.map((run) => subjectOf(run, group.kind))).size,
        taskOf(group.runs[0]!),
        group.runs[0]!.automation,
        catalogue,
      ),
      runs: group.runs,
    }));
}

/** Every activity in one line, for the tooltips and screen-reader labels. */
export const activitiesText = (activities: readonly SailActivity[]): string =>
  activities.map((activity) => activity.text).join(" · ");

/** What an active pill says. */
export interface PillActivity {
  /** The main activity. */
  text: string;
  /** How many runs are on something else, for the +N badge. */
  others: number;
  /** Every activity, for the tooltip. */
  all: string;
}

/** The pill's activity, or null while nothing runs. */
export function pillActivity(activities: readonly SailActivity[]): PillActivity | null {
  const [main, ...rest] = activities;
  if (!main) return null;
  return {
    text: main.text,
    others: rest.reduce((sum, activity) => sum + activity.runs.length, 0),
    all: activitiesText(activities),
  };
}

// ── Minimum time on the pill ─────────────────────────────────────────────

/** How long an activity stays on the pill at least, so a merge or an archive that takes a moment can be read. */
export const ACTIVITY_MIN_MS = 2_000;

/** What the pill shows, and since when its main activity has been the same. */
export interface HeldActivity {
  activity: PillActivity | null;
  since: number;
}

/**
 * What the pill should show next and in how many ms: `next` at once when nothing was shown or the main activity is
 * the same, otherwise once the shown one has had its minimum time. Null when it already shows `next`.
 */
export function nextHeld(
  held: HeldActivity,
  next: PillActivity | null,
  now: number,
): { held: HeldActivity; waitMs: number } | null {
  const shown = held.activity;
  if (shown?.text === next?.text) {
    if (shown?.others === next?.others && shown?.all === next?.all) return null;
    return { held: { activity: next, since: held.since }, waitMs: 0 };
  }
  const waitMs = shown ? Math.max(0, held.since + ACTIVITY_MIN_MS - now) : 0;
  return { held: { activity: next, since: now + waitMs }, waitMs };
}

// ── The popover's list ───────────────────────────────────────────────────

/** A row of the popover's "Working on now": one run. */
export interface ActivityRow {
  run: SailActiveRun;
  text: string;
  /** The task's title and the automation: "Cloud server mode · Review PRs". */
  detail: string;
}

/** One row per run, in the activities' order. */
export function activityRows(
  activities: readonly SailActivity[],
  tasks: readonly ActivityTask[],
  catalogue: Catalogue,
): ActivityRow[] {
  return activities.flatMap(({ runs }) =>
    runs.map((run) => {
      const task = tasks.find((t) => t.id === run.taskId);
      // Its activity already names a custom automation.
      const by = run.automation.startsWith(CUSTOM_AUTOMATION_PREFIX)
        ? "Custom automation"
        : automationTitleOf(catalogue, run.automation);
      return {
        run,
        text: sailActivities([run], tasks, catalogue)[0]!.text,
        detail: task ? `${task.title} · ${by}` : by,
      };
    }),
  );
}

/** "3:20" since the run started, or "queued" while it waits for its turn. */
export function runElapsed(run: Pick<SailActiveRun, "startedAt" | "createdAt" | "status">, now: Date): string {
  if (run.status === "queued") return "queued";
  const ms = now.getTime() - new Date(run.startedAt ?? run.createdAt).getTime();
  // The countdown rounds seconds up; time that has passed rounds down.
  return formatCountdown(Math.floor(ms / 1000) * 1000);
}
