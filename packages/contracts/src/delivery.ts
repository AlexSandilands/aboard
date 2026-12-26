import { isOfRepository } from "./repository.ts";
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

type ChildLike = Pick<TaskSummary, "id" | "number" | "status" | "resolution" | "archivedAt" | "blockedBy"> &
  Pick<TargetFields, "targetBranch" | "manual">;

/** Whether an epic's task goes where the epic does: one with a target of its own doesn't, nor a person's to-do. */
export const followsEpicDelivery = (child: Pick<TargetFields, "targetBranch" | "manual">): boolean =>
  !child.targetBranch && !child.manual;

/**
 * An epic's tasks that have started on its delivery: past Planned (In Progress, Review, or Done without being closed),
 * and not going elsewhere. Once one has, its branch and pull request already target the epic's base, so the delivery
 * can no longer switch back to main.
 */
export function startedEpicTasks<T extends ChildLike>(children: readonly T[]): T[] {
  return children.filter(
    (c) =>
      c.archivedAt === null &&
      followsEpicDelivery(c) &&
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

const isOpenPr = (snapshot: PrSnapshot | null | undefined): boolean =>
  snapshot?.state === "open" || snapshot?.state === "draft";

/** When the last of `links`' pull requests merged into `branch`; null when none has, as far as the board has read. */
export function lastMergeInto(branch: string, links: readonly TaskLink[]): string | null {
  const times = links.flatMap((l) =>
    l.kind === "pr" && l.snapshot?.state === "merged" && l.snapshot.baseRef === branch && l.snapshot.mergedAt
      ? [l.snapshot.mergedAt]
      : [],
  );
  return times.reduce<string | null>((a, b) => (a && Date.parse(a) >= Date.parse(b) ? a : b), null);
}

/**
 * The epic's own pull request from its branch among its `links`, and whether that took the epic's work into the default
 * branch. A branch the board made has only the epic's work on it, so any merge of it counts. One that existed already
 * has a life of its own: only its pull requests into the default branch are the epic's, and only a merge since the last
 * of the epic's work went in (`workIn`, lastMergeInto of its tasks' links) took all of it along. Null for none.
 */
export function epicPullRequest<L extends TaskLink>(
  epic: Pick<TaskSummary, "integrationBranch"> & { integrationBranchAdopted?: boolean },
  links: readonly L[],
  workIn: string | null,
): { link: L & PrTaskLink; merged: boolean } | null {
  const adopted = epic.integrationBranchAdopted === true;
  const own = links.flatMap((l): Array<L & PrTaskLink> => {
    // A fork's branch can have the same name, and isn't the epic's.
    if (l.kind !== "pr" || !l.ref || !l.snapshot || l.snapshot.isCrossRepository) return [];
    const { headRef, baseRef, defaultBranch } = l.snapshot;
    if (headRef !== epic.integrationBranch) return [];
    return adopted && (!baseRef || baseRef !== defaultBranch) ? [] : [l as L & PrTaskLink];
  });
  const took = ({ snapshot }: PrTaskLink): boolean =>
    snapshot?.state === "merged" &&
    (!adopted ||
      (workIn !== null && snapshot.mergedAt !== undefined && Date.parse(snapshot.mergedAt) >= Date.parse(workIn)));
  const merged = own.find(took);
  const open = own.find((l) => isOpenPr(l.snapshot));
  const link = merged ?? open ?? own[0];
  return link ? { link, merged: merged !== undefined } : null;
}
type PrTaskLink = Extract<TaskLink, { kind: "pr" }> & { ref: NonNullable<Extract<TaskLink, { kind: "pr" }>["ref"]> };

/**
 * Whether an integration epic's branch has merged into the default branch, and how the board knows: its PR from the
 * branch (epicPullRequest) shows merged, or the user marked it merged by hand. `pr` is that PR even while it is open,
 * so the panel can link to what the epic is waiting for. Null for an epic that delivers to main (or has no delivery
 * chosen), and for anything that isn't an epic. `workIn` matters only for a branch that existed already.
 */
export function epicBranchMerge(
  epic: Pick<TaskSummary, "kind" | "delivery" | "integrationBranch"> & {
    integrationBranchAdopted?: boolean;
    integrationMergedAt: string | null;
  },
  links: readonly TaskLink[],
  workIn: string | null = null,
): IntegrationMerge | null {
  if (epic.kind !== "epic" || epic.delivery !== "integration" || !epic.integrationBranch) return null;
  const own = epicPullRequest(epic, links, workIn);
  const pr = own?.link.ref ?? null;
  if (own?.merged) return { merged: true, by: "pr", pr };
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

type MergedPr = Extract<TaskLink, { kind: "pr" }> & { snapshot: PrSnapshot };
const mergedPrs = (links: readonly TaskLink[]): MergedPr[] =>
  links.filter((l): l is MergedPr => l.kind === "pr" && l.snapshot?.state === "merged");

const newestMerge = (merged: readonly PrSnapshot[]): PrSnapshot | null => {
  const timeOf = (pr: PrSnapshot) => (pr.mergedAt ? Date.parse(pr.mergedAt) : 0);
  return merged.reduce<PrSnapshot | null>((a, b) => (a && timeOf(a) > timeOf(b) ? a : b), null);
};

/**
 * The branch a Done task's code is on while it isn't on the default branch: its epic's, until the epic's branch has
 * merged, or a target somebody named, until a pull request has taken that one into the default branch. Null for
 * anything else, a task closed without being done included. `epic` is the task's parent, looked up by the caller.
 *
 * Told from the merge that took the work where it went at the time (`tookWork`), so that a target changed or cleared
 * since moves no mark; for one from before the board noted that, from the newest merge into where the task goes now.
 *
 * With the project's `repository`, a merge the board didn't note counts only in that one, and with null (the project has
 * none) not at all: the pull request of another says nothing of where this task's code is, though its branches may have
 * the same names. Left out, the caller doesn't know it and every merge counts.
 *
 * An epic's branch that existed already is released more than once, so there each task's own merge counts: what an
 * earlier release took to the default branch stays there when more of the epic's work goes in after it.
 */
export function codeBranch(
  task: Pick<TaskSummary, "kind" | "status" | "resolution" | "integrationBranch"> &
    Partial<Pick<TaskSummary, "links">> &
    TargetFields,
  epic: (Pick<TaskSummary, "integrationMerge"> & Partial<Pick<TaskSummary, "links">>) | null | undefined,
  repository?: string | null,
): string | null {
  if (task.kind === "epic" || task.status !== "done" || task.resolution !== null) return null;
  const target = taskTarget(task);
  const ofRepository = (l: MergedPr) => !!repository && l.ref !== null && isOfRepository(l.ref, repository);
  const merged = mergedPrs(task.links ?? [])
    .filter((l) => l.snapshot.tookWork || repository === undefined || ofRepository(l))
    .map((l) => l.snapshot);
  const took = newestMerge(merged.filter((pr) => pr.tookWork));
  const released = (pr: PrSnapshot | null): boolean => {
    if (!task.integrationBranchAdopted || !pr?.mergedAt) return false;
    const own = mergedPrs(task.links ?? []).find((l) => l.snapshot === pr);
    return (
      pr.reachedDefaultAt !== undefined ||
      mergedPrs(epic?.links ?? []).some(
        ({ ref, snapshot }) =>
          ref?.host === own?.ref?.host &&
          ref?.repo.toLowerCase() === own?.ref?.repo.toLowerCase() &&
          !snapshot.isCrossRepository &&
          snapshot.headRef === task.integrationBranch &&
          snapshot.baseRef === snapshot.defaultBranch &&
          snapshot.mergedAt !== undefined &&
          Date.parse(snapshot.mergedAt) >= Date.parse(pr.mergedAt!),
      )
    );
  };
  const inEpicBranch = (pr: PrSnapshot | null): string | null =>
    epic?.integrationMerge?.merged === false && !released(pr) ? task.integrationBranch : null;
  if (!took && target.source === "epic") {
    return inEpicBranch(newestMerge(merged.filter((pr) => pr.baseRef === target.branch)));
  }
  if (!took && target.source === "repository") return null;
  const arrived = merged.filter((pr) => pr.baseRef === target.branch || pr.baseRef === pr.defaultBranch);
  const last = took ?? newestMerge(arrived) ?? newestMerge(merged);
  // Without the default branch's name (a snapshot from before it was read) there is nothing to compare with.
  if (!last?.baseRef || !last.defaultBranch || last.baseRef === last.defaultBranch) return null;
  // The epic's own pull request says when its branch merged.
  if (last.baseRef === task.integrationBranch) return inEpicBranch(last);
  return last.reachedDefaultAt ? null : last.baseRef;
}
