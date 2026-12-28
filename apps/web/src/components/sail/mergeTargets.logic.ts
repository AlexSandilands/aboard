import { taskTarget, type TaskSummary } from "@repo/contracts";

/** What Merge ready PRs' detail shows from the board: the epics that deliver through a branch, and the tasks that never check with the user. */
export interface MergeTargetsInfo {
  /** Open epics with an integration branch, by number. */
  epics: Array<{ number: number; title: string; branch: string }>;
  /** Unfinished tasks set to Never (Check with me) that go into a target branch somebody named, by number. */
  targeted: Array<{ number: number; title: string }>;
  /** Unfinished tasks set to Never that go to main, as no branch was named and no epic has one, by number. */
  flagged: Array<{ number: number; title: string }>;
}

type Summary = Pick<
  TaskSummary,
  | "kind"
  | "number"
  | "title"
  | "status"
  | "archivedAt"
  | "integrationBranch"
  | "autoMerge"
  | "targetBranch"
  | "projectTargetBranch"
>;

export function mergeTargetsInfo(tasks: readonly Summary[]): MergeTargetsInfo {
  const open = tasks.filter((t) => t.archivedAt === null && t.status !== "done").sort((a, b) => a.number - b.number);
  const flagged = (...sources: ReturnType<typeof taskTarget>["source"][]) =>
    open
      .filter((t) => t.kind !== "epic" && t.autoMerge === true && sources.includes(taskTarget(t).source))
      .map((t) => ({ number: t.number, title: t.title }));
  return {
    epics: open.flatMap((t) =>
      t.kind === "epic" && t.integrationBranch
        ? [{ number: t.number, title: t.title, branch: t.integrationBranch }]
        : [],
    ),
    targeted: flagged("task", "project"),
    flagged: flagged("repository"),
  };
}

/** "#5 One-page checkout, #14 Offline mode and 2 more": at most `max` named. */
export function refList(items: ReadonlyArray<{ number: number; title: string }>, max = 2): string {
  const named = items.slice(0, max).map((i) => `#${i.number} ${i.title}`);
  const rest = items.length - named.length;
  if (rest > 0) return `${named.join(", ")} and ${rest} more`;
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : (named[0] ?? "");
}

/** The status under Epic branches, one fact: which epics deliver through a branch of their own. */
export function epicsStatus(info: MergeTargetsInfo): string {
  const n = info.epics.length;
  if (n === 0) return "No epic uses one yet";
  return `${n === 1 ? "1 epic" : `${n} epics`}: ${refList(info.epics)}`;
}

/** The status under Target branches and Main, one fact: which tasks that go there never check with the user. */
export function flaggedStatus(flagged: MergeTargetsInfo["flagged"]): string {
  const n = flagged.length;
  if (n === 0) return "No task that goes there is set to Never";
  return `${n} set to Never: ${refList(flagged)}`;
}
