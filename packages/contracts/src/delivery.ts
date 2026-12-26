import type { IntegrationMerge, PrSnapshot, TaskLink, TaskSummary } from "./schemas.ts";

/** Where every integration branch lives, so it reads as the epic's and never as a task's or Sail's own. */
export const EPIC_BRANCH_PREFIX = "epic/";

/** An epic's integration branch: `epic/<number>-<slug of the title>`, e.g. `epic/12-one-page-checkout`. */
export function epicBranchName(epic: { number: number; title: string }): string {
  const slug = epic.title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  return `${EPIC_BRANCH_PREFIX}${epic.number}${slug ? `-${slug}` : ""}`;
}

/** The longest branch name taken: past it a ref no longer fits a file name on every system. */
export const MAX_BRANCH_NAME = 200;

/** What decided a task's target branch, in the order they are asked. */
export type TargetSource = "task" | "epic" | "project" | "repository";

export interface TaskTarget {
  /** The branch; null for the repository's default, whose name only the git host knows for sure. */
  branch: string | null;
  source: TargetSource;
  /** The board made the branch (`epic/…`), so it may make it again when it is gone. Any other has to exist already. */
  boardMade: boolean;
}

/** What taskTarget reads of a task. Partial, as a prompt or a menu may know only part of one; what is missing isn't set. */
export type TargetFields = Partial<
  Pick<
    TaskSummary,
    "kind" | "manual" | "targetBranch" | "integrationBranch" | "integrationBranchAdopted" | "projectTargetBranch"
  >
>;

/**
 * The branch a task starts from, is reviewed against and goes into, and what decided it: its own target, else its epic's
 * branch, else its project's default, else the repository's default branch. The one place that decides: everything
 * that starts, reviews, completes or merges a task asks here (docs/features/github-prs.md#target-branches).
 */
export function taskTarget(task: TargetFields): TaskTarget {
  // An epic has no work of its own, and nothing starts on a manual task.
  if (task.kind !== "epic" && !task.manual) {
    if (task.targetBranch) return { branch: task.targetBranch, source: "task", boardMade: false };
    if (task.integrationBranch) {
      return { branch: task.integrationBranch, source: "epic", boardMade: !task.integrationBranchAdopted };
    }
    if (task.projectTargetBranch) return { branch: task.projectTargetBranch, source: "project", boardMade: false };
  }
  return { branch: null, source: "repository", boardMade: false };
}

/** Whether a task's work goes into a branch somebody named, which has to exist and which no older runner knows of. */
export const isNamedTarget = (target: TaskTarget): boolean => target.branch !== null && !target.boardMade;

/** The branches others' work goes into, which are never the task's own though its links may name them. */
export const basesOf = (task: TargetFields): Array<string | null> => [
  task.integrationBranch ?? null,
  taskTarget(task).branch,
];

type ChildLike = Pick<TaskSummary, "id" | "number" | "status" | "resolution" | "archivedAt" | "blockedBy">;

/**
 * An epic's tasks that have started: past Planned (In Progress, Review, or Done without being closed). Once one has,
 * its branch and pull request already target the epic's base, so the delivery can no longer switch back to main.
 */
export function startedEpicTasks<T extends ChildLike>(children: readonly T[]): T[] {
  return children.filter(
    (c) =>
      c.archivedAt === null &&
      (c.status === "in_progress" || c.status === "review" || (c.status === "done" && c.resolution === null)),
  );
}

/**
 * Whether to ask the user about integration-branch delivery for an epic: nobody chose a delivery yet, it is still open,
 * and its tasks look like they build on each other (two or more open ones with a blocks / blocked-by relation between
 * them) or there are enough of them to run as one feature (three or more Planned).
 */
export function deliveryHintApplies(
  epic: Pick<TaskSummary, "kind" | "delivery" | "archivedAt" | "status">,
  children: readonly ChildLike[],
): boolean {
  if (epic.kind !== "epic" || epic.delivery !== null || epic.archivedAt !== null || epic.status === "done")
    return false;
  const open = children.filter((c) => c.archivedAt === null && c.status !== "done");
  const ids = new Set(open.map((c) => c.id));
  const related = open.some((c) => c.blockedBy.some((b) => ids.has(b.id)));
  return (open.length >= 2 && related) || open.filter((c) => c.status === "planned").length >= 3;
}

/**
 * Sail's "Merge ready PRs" (the key is from when it was "Merge into epic branch"): merges task PRs into an
 * integration epic's branch and keeps its PR, and with Into main on, merges tasks flagged Auto-merge into main.
 */
export const SAIL_MERGE_EPIC_PRS = "merge_epic_prs";

/**
 * The start of the dedupe key of every run recording why a flagged task can't merge by itself, into the default branch
 * or its target; it merges nothing.
 */
export const MAIN_HOLD_KEY_PREFIX = "main-hold:";

/**
 * Whether an integration epic's branch has merged into the default branch, and how the board knows: its PR from the
 * branch (any linked PR whose head is the branch) shows merged, or the user marked it merged by hand. `pr` is that PR
 * even while it is open, so the panel can link to what the epic is waiting for. Null for an epic that delivers to
 * main (or has no delivery chosen), and for anything that isn't an epic.
 */
export function epicBranchMerge(
  epic: Pick<TaskSummary, "kind" | "delivery" | "integrationBranch"> & {
    integrationBranchAdopted?: boolean;
    integrationMergedAt: string | null;
  },
  links: readonly TaskLink[],
): IntegrationMerge | null {
  if (epic.kind !== "epic" || epic.delivery !== "integration" || !epic.integrationBranch) return null;
  const branch = epic.integrationBranch;
  // A fork's branch can have the same name, and isn't the epic's.
  const prs = links.flatMap((l) =>
    l.kind === "pr" && l.ref && l.snapshot?.headRef === branch && !l.snapshot.isCrossRepository ? [l] : [],
  );
  // A branch that existed already may have merged before the epic used it, and go on: its open pull request is what the
  // epic's work goes in by.
  const open = prs.find((l) => l.snapshot?.state === "open" || l.snapshot?.state === "draft");
  const merged = epic.integrationBranchAdopted && open ? undefined : prs.find((l) => l.snapshot?.state === "merged");
  const shown = merged ?? open ?? prs[0];
  const pr = shown?.ref ?? null;
  if (merged) return { merged: true, by: "pr", pr };
  if (epic.integrationMergedAt) return { merged: true, by: "manual", pr };
  return { merged: false, by: null, pr };
}

/**
 * Whether an integration epic's tasks are all done and only the merge of its branch into the default branch is left:
 * the state in which it sits in Review with a "waiting for merge" badge, and can be marked merged. A closed epic waits
 * for nothing: closing it left its branch unmerged for good.
 */
export function awaitingBranchMerge(task: Pick<TaskSummary, "integrationMerge" | "rollup" | "resolution">): boolean {
  return (
    task.resolution === null &&
    task.integrationMerge?.merged === false &&
    task.rollup !== null &&
    task.rollup.total > 0 &&
    task.rollup.done === task.rollup.total
  );
}

/**
 * The epic's integration branch when a Done task's code is only there: the task merged into it and the epic's branch
 * hasn't merged into the default branch yet. Null for anything else (a task closed without being done, a task in an
 * epic delivered to main or with a target of its own, or once the branch merged). `epic` is the task's parent, looked
 * up by the caller.
 */
export function unmergedEpicBranch(
  task: Pick<TaskSummary, "kind" | "status" | "resolution" | "integrationBranch"> & TargetFields,
  epic: Pick<TaskSummary, "integrationMerge"> | null | undefined,
): string | null {
  if (task.kind === "epic" || task.status !== "done" || task.resolution !== null) return null;
  const target = taskTarget(task);
  return target.source === "epic" && epic?.integrationMerge?.merged === false ? target.branch : null;
}

/**
 * The target somebody named for a Done task (its own, or its project's) while its work is only there: its last pull
 * request merged into that branch, and no pull request has taken the branch into the default one since.
 */
function unmergedTargetBranch(
  task: Pick<TaskSummary, "kind" | "status" | "resolution"> & Partial<Pick<TaskSummary, "links">> & TargetFields,
): string | null {
  if (task.status !== "done" || task.resolution !== null) return null;
  const { source } = taskTarget(task);
  if (source !== "task" && source !== "project") return null;
  const merged = (task.links ?? []).flatMap((l) =>
    l.kind === "pr" && l.snapshot?.state === "merged" ? [l.snapshot] : [],
  );
  const timeOf = (pr: PrSnapshot) => (pr.mergedAt ? Date.parse(pr.mergedAt) : 0);
  const last = merged.reduce<PrSnapshot | null>((a, b) => (a && timeOf(a) > timeOf(b) ? a : b), null);
  // Without the default branch's name (a snapshot from before it was read) there is nothing to compare with.
  if (!last?.baseRef || !last.defaultBranch || last.baseRef === last.defaultBranch) return null;
  return last.reachedDefaultAt ? null : last.baseRef;
}

/** The branch a Done task's code is on while it isn't on the default branch, its epic's or its own target; else null. */
export function codeBranch(
  task: Parameters<typeof unmergedEpicBranch>[0] & Parameters<typeof unmergedTargetBranch>[0],
  epic: Parameters<typeof unmergedEpicBranch>[1],
): string | null {
  return unmergedEpicBranch(task, epic) ?? unmergedTargetBranch(task);
}
