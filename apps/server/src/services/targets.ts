import {
  basesOf,
  isOfRepository,
  notStartedYet,
  taskLabel,
  type TargetFields,
  type TaskLink,
  type TaskSummary,
  type TaskTarget,
} from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";
import { toLink } from "../db/repos/links.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { AppError } from "../errors.ts";
import { branchNameProblem } from "../integrations/git/gitHost.ts";

// What a target branch may be, as far as the board can tell without asking the git host
// (docs/features/github-prs.md#target-branches). That it exists is asked of the host first, by whoever takes the name
// (Integrations.checkTargetBranch).

/** Git takes these, but the name goes into commands agents are told to run (`gh pr create --base <branch>`). */
const SHELL_SPECIALS = /^#|["'`$;&|<>(){}!]/;

/** Throws VALIDATION for a name that can't be a target branch. */
export function assertTargetName(branch: string): void {
  const problem =
    branchNameProblem(branch) ??
    (SHELL_SPECIALS.test(branch) ? "it has a character that means something else in a command" : null);
  if (problem) throw new AppError("VALIDATION", `${branch} can't be a target branch: ${problem}`);
}

/** An integration epic's branch and whose it is, for the epic itself and for its tasks; no branch otherwise. */
export function integrationBranchOf(
  record: TaskRecord,
  parent: TaskRecord | undefined,
): Pick<TaskSummary, "integrationBranch" | "integrationBranchAdopted"> {
  const epic = record.kind === "epic" ? record : parent;
  return epic?.delivery === "integration" && epic.integrationBranch
    ? { integrationBranch: epic.integrationBranch, integrationBranchAdopted: epic.integrationBranchAdopted }
    : { integrationBranch: null, integrationBranchAdopted: false };
}

/** What decides where a stored task's work goes. A manual one reads as any other, as an agent can switch that. */
export const targetFieldsOf = (repos: Repos, task: TaskRecord): TargetFields => ({
  ...integrationBranchOf(task, task.parentId ? (repos.tasks.get(task.parentId) ?? undefined) : undefined),
  targetBranch: task.targetBranch,
  projectTargetBranch: repos.projects.get(task.projectId)?.targetBranch ?? null,
});

/** Every project of the project's repository, itself included: a branch of the one is the same branch in the others. */
export function projectsOfRepository(repos: Repos, projectId: string): string[] {
  const repository = repos.projects.get(projectId)?.repository;
  return repository ? repos.projects.byRepository(repository).map((p) => p.id) : [projectId];
}

/** What repositories call their default branch, for a board that has read no pull request to tell it. */
const USUAL_DEFAULTS = ["main", "master"];

/**
 * The open task whose own work is on `branch`, in any project of the repository: merged into, that work would be under
 * another's, and be deleted with it. Told from its open pull request, the branch it goes on on since it moved machines,
 * or, once it has started, the branch its T3 thread is on. An epic has none: its branch is made for others' work to go
 * into.
 */
export function taskOnBranch(repos: Repos, branch: string, projectId: string): TaskRecord | null {
  const repository = repos.projects.get(projectId)?.repository;
  const open = projectsOfRepository(repos, projectId)
    .flatMap((id) => repos.tasks.list({ projectId: id }))
    .filter((task) => task.kind !== "epic" && task.status !== "done");
  const byId = new Map(open.map((task) => [task.id, task]));
  const moved = open.find((task) => task.workingBranch?.name === branch);
  if (moved) return moved;
  // A linked pull request may be of another repository, whose branches have names of their own.
  const links = repos.links
    .forTasks([...byId.keys()])
    .map(toLink)
    .filter((l) => l.kind !== "pr" || !repository || (l.ref !== null && isOfRepository(l.ref, repository)));
  const defaults = new Set([
    ...USUAL_DEFAULTS,
    ...links.flatMap((l) => (l.kind === "pr" && l.snapshot?.defaultBranch ? [l.snapshot.defaultBranch] : [])),
  ]);
  const isOn = (link: TaskLink, task: TaskRecord): boolean => {
    if (link.kind === "pr") {
      const { headRef, state, isCrossRepository } = link.snapshot ?? {};
      return headRef === branch && !isCrossRepository && (state === "open" || state === "draft");
    }
    if (link.kind !== "t3_thread" || link.role === "followup" || link.snapshot?.archived) return false;
    // A thread that only plans sits on whatever the project's folder has checked out, and one that works there is on
    // the branch its work goes into.
    if (link.planning || link.snapshot?.branch !== branch || notStartedYet(task.status) || defaults.has(branch)) {
      return false;
    }
    return !basesOf(targetFieldsOf(repos, task)).includes(branch);
  };
  const link = links.find((l) => isOn(l, byId.get(l.taskId)!));
  return link ? byId.get(link.taskId)! : null;
}

/** Throws VALIDATION when `branch` can't be what work in the project goes into. `taskId`: the task it is chosen for. */
export function assertTargetBranch(repos: Repos, branch: string, projectId: string, taskId: string | null): void {
  assertTargetName(branch);
  const other = taskOnBranch(repos, branch, projectId);
  if (!other) return;
  throw new AppError(
    "VALIDATION",
    other.id === taskId
      ? `${branch} is the branch ${taskLabel(other)}'s own work is on, so it can't be its target too`
      : `${branch} is the branch ${taskLabel(other)}'s own work is on, and that task is still open. Block this task on ` +
          `${taskLabel(other)} instead, or choose another branch`,
  );
}

/** How a refusal names what a target came from. */
export function targetFrom(target: TaskTarget): string {
  if (target.source === "task") return "its target branch";
  if (target.source === "epic") return "its epic's branch";
  if (target.source === "project") return "its project's target branch";
  return "the repository's default branch";
}
