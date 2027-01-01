import { TASK_STATUSES, type TaskLink, type TaskStatus, type TaskSummary } from "@repo/contracts";

export interface EpicChildGroup {
  status: TaskStatus;
  tasks: ReadonlyArray<TaskSummary>;
}

/** An epic's children grouped by status in board order, empty groups left out. Archived children go last in their group. */
export function epicChildGroups(children: ReadonlyArray<TaskSummary>): EpicChildGroup[] {
  return TASK_STATUSES.flatMap(({ value }) => {
    const tasks = children
      .filter((c) => c.status === value)
      .sort((a, b) => Number(a.archivedAt !== null) - Number(b.archivedAt !== null));
    return tasks.length ? [{ status: value, tasks }] : [];
  });
}

/** Epics a task can join: open ones in its project, by number. None for an epic, since epics don't nest. */
export function epicOptions(
  tasks: ReadonlyArray<TaskSummary>,
  task: Pick<TaskSummary, "kind" | "projectId">,
): TaskSummary[] {
  if (task.kind === "epic") return [];
  return tasks
    .filter((t) => t.kind === "epic" && t.projectId === task.projectId && t.archivedAt === null)
    .sort((a, b) => a.number - b.number);
}

/** The "Show on board" button for an epic: its label, whether it's pressed, and the epic filter a click sets. */
export function showOnBoardToggle(
  epicId: string,
  activeFilter: string | null,
): { label: string; pressed: boolean; next: string | null } {
  const pressed = activeFilter === epicId;
  return { label: pressed ? "Showing on board" : "Show on board", pressed, next: pressed ? null : epicId };
}

type EpicWithPr = Partial<Pick<TaskSummary, "integrationMerge" | "links">>;
type PrTaskLink = Extract<TaskLink, { kind: "pr" }>;

/** The link of the epic's own pull request, the one its merge is read from; null before it has one. */
export function epicPrLink(epic: EpicWithPr): PrTaskLink | null {
  const pr = epic.integrationMerge?.pr;
  const isIts = (l: TaskLink): l is PrTaskLink =>
    l.kind === "pr" && l.ref?.number === pr?.number && l.ref?.repo === pr?.repo;
  return (pr && epic.links?.find(isIts)) ?? null;
}

/**
 * Where the epic's branch merges: its pull request's own base, which needn't be the default branch, else `defaultBranch`,
 * which is null while it isn't known.
 */
export const epicMergesInto = (epic: EpicWithPr, defaultBranch: string | null): string =>
  epicPrLink(epic)?.snapshot?.baseRef ?? defaultBranch ?? "the default branch";

/** What the delivery means for the epic, in a line. `defaultBranch` is null while it isn't known. */
export function deliveryDescription(
  epic: Pick<TaskSummary, "integrationBranch"> & Partial<Pick<TaskSummary, "projectTargetBranch">>,
  defaultBranch: string | null,
): string {
  return epic.integrationBranch
    ? `You merge the epic's pull request into ${defaultBranch ?? "the default branch"}`
    : `Each task opens a pull request to ${epic.projectTargetBranch ?? "the default branch"}, and you merge it. A task with a target branch of its own goes there instead.`;
}
