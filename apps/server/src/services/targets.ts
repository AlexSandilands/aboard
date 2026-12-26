import { taskLabel, type TaskTarget } from "@repo/contracts";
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

/**
 * The open task whose own work is on `branch`, in any project of the repository: merged into, that work would be under
 * another's, and be deleted with it. Told from its open pull request, or the branch it goes on on since it moved machines.
 * An epic has none: its branch is made for others' work to go into.
 */
export function taskOnBranch(repos: Repos, branch: string, projectId: string): TaskRecord | null {
  const repository = repos.projects.get(projectId)?.repository;
  const projects = repository ? repos.projects.byRepository(repository).map((p) => p.id) : [projectId];
  const open = projects
    .flatMap((id) => repos.tasks.list({ projectId: id }))
    .filter((task) => task.kind !== "epic" && task.status !== "done");
  const byId = new Map(open.map((task) => [task.id, task]));
  const moved = open.find((task) => task.workingBranch?.name === branch);
  if (moved) return moved;
  for (const link of repos.links.forTasks([...byId.keys()]).map(toLink)) {
    if (link.kind !== "pr" || !link.snapshot || link.snapshot.isCrossRepository) continue;
    const { headRef, state } = link.snapshot;
    if (headRef === branch && (state === "open" || state === "draft")) return byId.get(link.taskId) ?? null;
  }
  return null;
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
