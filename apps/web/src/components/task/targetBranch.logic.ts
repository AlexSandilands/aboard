import { taskTarget, type ProjectBranches, type TargetFields, type TaskSummary } from "@repo/contracts";

/** What a target is called while it is the repository's default branch, whose name only GitHub knows for sure. */
export const DEFAULT_BRANCH_LABEL = "Default branch";

/** The branch a task goes into and what decided it, as its row shows them. */
export function targetLabel(task: TargetFields): { branch: string; from: string } {
  const { branch, source } = taskTarget(task);
  const from = {
    task: "set on this task",
    epic: "its epic's branch",
    project: "its project's default target",
    repository: "of the repository",
  }[source];
  return { branch: branch ?? DEFAULT_BRANCH_LABEL, from };
}

/** What a task goes into with no target of its own: the picker's first choice. */
export function followedTarget(task: TargetFields): { label: string; detail: string } {
  const { branch, source } = taskTarget({ ...task, targetBranch: null });
  const label = { task: "Follow", epic: "Follow the epic", project: "Follow the project", repository: "No target" }[
    source
  ];
  return { label, detail: branch ?? "the default branch" };
}

export interface BranchChoice {
  name: string;
  badge: "default" | "not on GitHub" | null;
  disabledReason: string | null;
}

/**
 * The branches to pick from: those the server found that have the search in their name (its answer may still be for what
 * was typed a moment ago). The one chosen now comes first when nothing is searched, also when GitHub hasn't got it.
 */
export function branchChoices(
  found: ProjectBranches,
  query: string,
  { chosen, noDefault = null }: { chosen: string | null; noDefault?: string | null },
): BranchChoice[] {
  const q = query.trim().toLowerCase();
  const choice = (name: string): BranchChoice => ({
    name,
    badge: name === found.defaultBranch ? "default" : null,
    disabledReason: name === found.defaultBranch ? noDefault : null,
  });
  const rows = found.branches.filter((name) => name.toLowerCase().includes(q)).map(choice);
  if (!chosen || q) return rows;
  const rest = rows.filter((row) => row.name !== chosen);
  // Not among them all: deleted. Not among the first of many: just not read.
  const gone = rest.length === rows.length && !found.more;
  return [gone ? { name: chosen, badge: "not on GitHub", disabledReason: null } : choice(chosen), ...rest];
}

/**
 * The task's target, when GitHub says it was deleted under the pull requests that went into it. A later one that has its
 * base means the branch was pushed again.
 */
export function targetGone(task: TargetFields & Pick<TaskSummary, "status" | "links">): string | null {
  const { branch } = taskTarget(task);
  if (!branch || task.kind === "epic" || task.manual || task.status === "done") return null;
  const into = task.links.flatMap((l) => (l.kind === "pr" && l.snapshot?.baseRef === branch ? [l.snapshot] : []));
  return into.length > 0 && into.every((snapshot) => snapshot.baseRefGone) ? branch : null;
}

/**
 * The open pull request that goes into another branch than the task's target, which the board doesn't move: Sail won't
 * merge it until it does.
 */
export function prElsewhere(
  task: TargetFields & Pick<TaskSummary, "status" | "links">,
): { number: number; base: string; target: string } | null {
  if (task.kind === "epic" || task.manual || task.status === "done") return null;
  for (const link of task.links) {
    if (link.kind !== "pr" || !link.ref || !link.snapshot) continue;
    const { ref, snapshot } = link;
    if (snapshot.state !== "open" && snapshot.state !== "draft") continue;
    const target = taskTarget(task).branch ?? snapshot.defaultBranch;
    if (target && snapshot.baseRef && snapshot.baseRef !== target) {
      return { number: ref.number, base: snapshot.baseRef, target };
    }
  }
  return null;
}
